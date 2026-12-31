// Dismissing a finding from the pull request page: the cards of the findings that hold the approval with their
// button, the one dialog's reason and same-title box, the request the page makes, the sentences it shows and the
// palette item. Pure functions from the documents the local API answers.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { REASON_MAX as CORE_REASON_MAX } from '../../src/core/findingDismissals.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
const NOW = Date.parse('2026-11-25T21:00:00Z')
const HEAD = 'a'.repeat(40)
const REF = '0123abcd'

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type View = {
  title: string
  text: string
  facts: [string, string][]
  confirm: string
  reason?: { max: number }
  siblings?: { id: string; title: string; path: string }[]
}
type Render = {
  REASON_MAX: number
  parseAction(data: unknown): Record<string, unknown> | null
  actionRequest(action: unknown): { path: string; body: string }
  confirmView(action: unknown, doc?: unknown): View
  checkAnswers(
    view: View,
    typed: { reason?: string | undefined; include?: boolean | undefined },
  ): { ok: boolean; say?: string; reason?: string; include?: boolean }
  actionOutcome(status: number, body: unknown, kind: string): { say: string; ok?: boolean }
  unkeyedFocusables(nodes: Node[]): unknown[]
  toDom(doc: unknown, node: Node): { attributes: { name: string }[] }
}
type Pull = { pullView(doc: unknown, now: number, tab?: string): Node[] }
type Screens = {
  paletteResults(
    context: unknown,
    query: string,
  ): {
    items: { id: string; label: string; run: { kind: string; action?: Record<string, unknown> } }[]
  }
}
let render: Render
let pull: Pull
let screens: Screens
before(async () => {
  const load = async <T>(file: string): Promise<T> =>
    (await import(pathToFileURL(join(FOLDER, file)).href)) as T
  render = await load<Render>('render.js')
  pull = await load<Pull>('pull.js')
  screens = await load<Screens>('screens.js')
})

const walk = (nodes: (Node | string)[], visit: (n: Node) => void): void => {
  for (const n of nodes) {
    if (typeof n === 'string') continue
    visit(n)
    walk(n.children, visit)
  }
}
const nodesOf = (nodes: (Node | string)[], test: (n: Node) => boolean): Node[] => {
  const out: Node[] = []
  walk(nodes, (n) => {
    if (test(n)) out.push(n)
  })
  return out
}
const textOf = (node: Node | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('')

const holding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'F1',
  severity: 'major',
  category: 'correctness',
  path: 'src/uploader.ts',
  title: 'The retry runs after the upload',
  kind: 'kept',
  security: false,
  ref: REF,
  dismissed: null,
  raised: null,
  siblings: [],
  ...over,
})
const findings = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  head: HEAD,
  holding: [holding()],
  gone: [],
  ...over,
})
const doc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repo: 'acme/api',
  number: 412,
  url: 'https://github.com/acme/api/pull/412',
  title: 'Add retry to the uploader',
  author: 'sam',
  review: null,
  jobs: [{ id: 1, state: 'done', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
  outcomes: [],
  notifications: [],
  activity: [{ id: 1, at: '2026-11-25T20:36:00.000Z', detail: 'review done' }],
  detail: null,
  draft: null,
  truncated: false,
  findings: findings(),
  ...over,
})
const data = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  action: 'dismiss-finding',
  repo: 'acme/api',
  number: '412',
  finding: 'F1',
  head: HEAD,
  ref: REF,
  ...over,
})

const cards = (nodes: Node[]): Node[] =>
  nodesOf(nodes, (n) => n.attrs['data-finding-card'] !== undefined)
const buttons = (nodes: Node[]): Node[] =>
  nodesOf(nodes, (n) => n.tag === 'button' && n.attrs['data-finding'] !== undefined)

describe('the findings that hold the approval, on the pull request page', () => {
  it('calls a held question a question, and says a missing file in a sentence', () => {
    const list = [
      holding({ kind: 'question', fixFirst: { why: 'It may charge twice.' } }),
      holding({ id: 'F2', path: 'tests/a.test.ts', outside: { exists: false }, fixFirst: {} }),
    ]
    const [asked, missing] = cards(
      pull.pullView(doc({ findings: findings({ holding: list }) }), NOW),
    )
    assert.match(textOf(asked!), /Major question/)
    assert.match(textOf(asked!), /Answer before merging: It may charge twice\./)
    assert.match(textOf(missing!), /Fix before merging\./)
    assert.doesNotMatch(textOf(missing!), /question/)
    assert.match(textOf(missing!), /The file it names is not in this commit: tests\/a\.test\.ts/)
    assert.equal(nodesOf([missing!], (n) => n.attrs['class'] === 'where').length, 0)
  })

  it('says which findings can follow later, and heads a list of only those so', () => {
    const headed = (...list: Record<string, unknown>[]): string =>
      pull
        .pullView(doc({ findings: findings({ holding: list }) }), NOW)
        .map(textOf)
        .join(' ')
    const follows = holding({ id: 'F2', severity: 'minor', canFollow: true })
    const mixed = headed(holding(), follows)
    assert.match(mixed, /Findings holding the approval/)
    assert.equal(mixed.split('Can follow later: it does not hold the approval.').length, 2)
    const only = headed(follows)
    assert.match(only, /Findings that can follow later/)
    assert.doesNotMatch(only, /Findings holding the approval/)
  })

  it('draws a card for each with its severity, file, id and title, and a Dismiss button carrying what it was drawn from', () => {
    const nodes = pull.pullView(doc(), NOW)
    const [card] = cards(nodes)
    assert.ok(card)
    assert.equal(card.attrs['data-finding'], 'F1')
    assert.equal(card.attrs['data-head'], HEAD)
    assert.equal(card.attrs['data-ref'], REF)
    assert.equal(card.attrs['data-dismissed'], 'no')
    const text = textOf(card)
    for (const part of ['Major', 'src/uploader.ts', 'F1', 'The retry runs after the upload']) {
      assert.ok(text.includes(part), part)
    }
    const [button] = buttons(nodes)
    assert.ok(button)
    assert.deepEqual(
      [button.attrs['data-action'], button.attrs['data-repo'], button.attrs['data-number']],
      ['dismiss-finding', 'acme/api', '412'],
    )
    assert.deepEqual(
      [button.attrs['data-finding'], button.attrs['data-head'], button.attrs['data-ref']],
      ['F1', HEAD, REF],
    )
    assert.equal(textOf(button).startsWith('Dismiss finding'), true)
    assert.deepEqual(render.unkeyedFocusables(nodes), [])
  })

  it('says a finding is dismissed, with the reason and when, and offers Undo instead', () => {
    const nodes = pull.pullView(
      doc({
        findings: findings({
          holding: [
            holding({ dismissed: { reason: 'by design', at: '2026-11-25T20:50:00.000Z' } }),
          ],
        }),
      }),
      NOW,
    )
    const [card] = cards(nodes)
    assert.ok(card)
    assert.equal(card.attrs['data-dismissed'], 'yes')
    assert.ok(textOf(card).includes('Dismissed by you'))
    assert.ok(textOf(card).includes('by design'))
    const notes = nodesOf(card.children as Node[], (n) => n.attrs['class'] === 'finding-note').map(
      textOf,
    )
    assert.equal(notes[1], 'Reason: by design', 'the reason is on its own line, labelled')
    assert.ok(
      notes.every((n) => !n.startsWith(':')),
      'no note starts with a stray colon',
    )
    const [button] = buttons(nodes)
    assert.equal(button?.attrs['data-action'], 'undismiss-finding')
    assert.ok(textOf(button as Node).startsWith('Undo dismissal'))
  })

  it('says why a dismissal no longer reaches a finding that was rated up', () => {
    const nodes = pull.pullView(
      doc({ findings: findings({ holding: [holding({ raised: 'severity' })] }) }),
      NOW,
    )
    assert.ok(textOf(cards(nodes)[0] as Node).includes('rated higher now'))
  })

  it('lists a dismissal the newest review no longer shows, which can still be undone by its D id', () => {
    const gone = {
      id: 'D1',
      ref: REF,
      title: 'An old finding',
      reason: 'fixed elsewhere',
      at: '2026-11-25T20:00:00.000Z',
    }
    const nodes = pull.pullView(doc({ findings: findings({ holding: [], gone: [gone] }) }), NOW)
    const [button] = buttons(nodes)
    assert.deepEqual(
      [button?.attrs['data-action'], button?.attrs['data-finding']],
      ['undismiss-finding', 'D1'],
    )
    const card = cards(nodes)[0] as Node
    const notes = nodesOf(card.children as Node[], (n) => n.attrs['class'] === 'finding-note').map(
      textOf,
    )
    assert.equal(notes[1], 'Reason: fixed elsewhere')
    assert.equal(notes[2], 'The newest review did not report it again.')
    assert.ok(notes.every((n) => !n.startsWith(':')))
  })

  it('draws nothing when the pull request has no findings view, or one with nothing in it, or a malformed one', () => {
    for (const none of [
      null,
      undefined,
      findings({ holding: [], gone: [] }),
      [{ body: 'x' }],
      { holding: 'x', gone: 3 },
    ]) {
      const nodes = pull.pullView(doc({ findings: none }), NOW)
      assert.equal(cards(nodes).length, 0, JSON.stringify(none))
      assert.equal(buttons(nodes).length, 0)
    }
  })

  it('draws a finding’s own text as text, never as markup', () => {
    const nodes = pull.pullView(
      doc({
        findings: findings({
          holding: [holding({ title: '<img src=x onerror=alert(1)>', path: '<b>x</b>' })],
        }),
      }),
      NOW,
    )
    assert.ok(textOf(cards(nodes)[0] as Node).includes('<img src=x onerror=alert(1)>'))
    assert.equal(
      nodesOf(nodes, (n) => n.tag === 'img' || (n.tag === 'b' && textOf(n) === 'x')).length,
      0,
    )
  })

  it('keeps only attributes it checked: a head or ref or id that is not the right shape is dropped from the element', () => {
    const made: { setAttribute(n: string, v: string): void; attributes: [string, string][] }[] = []
    const fake = {
      createTextNode: (t: string) => ({ text: t }),
      createElement: () => {
        const el = {
          attributes: [] as [string, string][],
          style: { setProperty() {} },
          setAttribute(n: string, v: string) {
            this.attributes.push([n, v])
          },
          appendChild() {},
        }
        made.push(el)
        return el
      },
    }
    const bad: Node = {
      tag: 'button',
      attrs: {
        'data-finding': 'F1; drop',
        'data-head': 'nothex',
        'data-ref': 'xyz',
        'data-dismissed': 'maybe',
        'data-finding-card': '<x>',
      },
      children: [],
    }
    render.toDom(fake, bad)
    assert.deepEqual(made[0]?.attributes, [])
    const good: Node = {
      tag: 'button',
      attrs: { 'data-finding': 'D12', 'data-head': HEAD, 'data-ref': REF, 'data-dismissed': 'yes' },
      children: [],
    }
    render.toDom(fake, good)
    assert.equal(made[1]?.attributes.length, 4)
  })
})

describe('the button, checked again before anything is asked', () => {
  it('turns the data a button carries into an action, with the id, the head and the ref', () => {
    assert.deepEqual(render.parseAction(data()), {
      kind: 'dismiss-finding',
      repo: 'acme/api',
      number: 412,
      id: 'F1',
      head: HEAD,
      ref: REF,
    })
    assert.equal(
      render.parseAction(data({ action: 'undismiss-finding', finding: 'D3' }))?.['id'],
      'D3',
    )
  })

  it('refuses a button whose id, head, ref, repository or number is not the right shape or is missing', () => {
    for (const bad of [
      data({ finding: 'F0' }),
      data({ finding: 'X1' }),
      data({ finding: 'F1 ' }),
      data({ finding: undefined }),
      data({ head: 'a'.repeat(39) }),
      data({ head: 'A'.repeat(40) }),
      data({ head: undefined }),
      data({ ref: '0123abc' }),
      data({ ref: '0123ABCD' }),
      data({ ref: undefined }),
      data({ repo: '../x' }),
      data({ number: '0' }),
      data({ number: undefined }),
    ]) {
      assert.equal(render.parseAction(bad), null, JSON.stringify(bad))
    }
  })
})

describe('the request the page makes', () => {
  const seen = {
    kind: 'dismiss-finding',
    repo: 'acme/api',
    number: 412,
    id: 'F1',
    head: HEAD,
    ref: REF,
  }

  it('sends the record’s head and the finding’s ref with the id, the reason and the include, to the findings path only', () => {
    const request = render.actionRequest({ ...seen, reason: 'by design', includeSameTitle: true })
    assert.equal(request.path, '/api/findings/dismiss')
    assert.deepEqual(JSON.parse(request.body), {
      repository: 'acme/api',
      number: 412,
      id: 'F1',
      head: HEAD,
      ref: REF,
      reason: 'by design',
      includeSameTitle: true,
    })
    const plain = JSON.parse(
      render.actionRequest({ ...seen, reason: 'by design', includeSameTitle: false }).body,
    )
    assert.equal('includeSameTitle' in plain, false)
    assert.equal(plain.head, HEAD)
    assert.equal(plain.ref, REF)
  })

  it('sends an undo with the head and ref and no reason', () => {
    const request = render.actionRequest({
      ...seen,
      kind: 'undismiss-finding',
      id: 'D1',
      reason: 'ignored',
    })
    assert.equal(request.path, '/api/findings/undismiss')
    assert.deepEqual(JSON.parse(request.body), {
      repository: 'acme/api',
      number: 412,
      id: 'D1',
      head: HEAD,
      ref: REF,
    })
  })
})

describe('the dialog', () => {
  const dismiss = {
    kind: 'dismiss-finding',
    repo: 'acme/api',
    number: 412,
    id: 'F1',
    head: HEAD,
    ref: REF,
  }

  it('asks for a reason capped as the command caps it, and names the finding and what happens', () => {
    const view = render.confirmView(dismiss, doc())
    assert.equal(view.title, 'Dismiss this finding?')
    assert.equal(view.confirm, 'Dismiss finding')
    assert.deepEqual(view.reason, { max: CORE_REASON_MAX })
    assert.equal(render.REASON_MAX, CORE_REASON_MAX)
    assert.ok(view.text.includes('F1 (The retry runs after the upload)'))
    assert.ok(view.text.includes('Nothing changes on GitHub until a review posts'))
    assert.ok(view.text.includes('Other findings may still hold the approval'))
    assert.ok(!view.text.includes('PRowlet queues a review'), 'it does not promise one')
    assert.deepEqual(view.siblings, [])
  })

  it('names the same-title findings a dismissal would also reach', () => {
    const sibling = holding({
      id: 'F2',
      title: 'The retry runs after the upload',
      siblings: ['F1'],
    })
    const withSiblings = doc({
      findings: findings({ holding: [holding({ siblings: ['F2'] }), sibling] }),
    })
    const view = render.confirmView(dismiss, withSiblings)
    assert.deepEqual(view.siblings, [
      { id: 'F2', title: 'The retry runs after the upload', path: 'src/uploader.ts' },
    ])
  })

  it('needs a reason: an empty or blank one is refused with a sentence, and the dialog stays open', () => {
    const view = render.confirmView(dismiss, doc())
    for (const blank of [undefined, '', '   ', '\n\t']) {
      const checked = render.checkAnswers(view, { reason: blank })
      assert.equal(checked.ok, false, JSON.stringify(blank))
      assert.match(checked.say ?? '', /Say why this is not a problem/)
    }
    const fine = render.checkAnswers(view, { reason: '  by design  ' })
    assert.deepEqual(fine, { ok: true, reason: 'by design', include: false })
  })

  it('refuses a reason longer than the command keeps instead of cutting it, saying its length and the limit', () => {
    const view = render.confirmView(dismiss, doc())
    const checked = render.checkAnswers(view, { reason: 'x'.repeat(CORE_REASON_MAX + 50) })
    assert.equal(checked.ok, false)
    assert.equal(checked.reason, undefined)
    assert.match(
      checked.say ?? '',
      new RegExp(`${CORE_REASON_MAX + 50} characters and the limit is ${CORE_REASON_MAX}`),
    )
  })

  it('needs the owner’s explicit include when the dismissal would also reach others', () => {
    const view = render.confirmView(
      dismiss,
      doc({
        findings: findings({ holding: [holding({ siblings: ['F2'] }), holding({ id: 'F2' })] }),
      }),
    )
    const refused = render.checkAnswers(view, { reason: 'by design', include: false })
    assert.equal(refused.ok, false)
    assert.match(refused.say ?? '', /also reaches F2/)
    assert.match(refused.say ?? '', /Tick the box/)
    assert.deepEqual(render.checkAnswers(view, { reason: 'by design', include: true }), {
      ok: true,
      reason: 'by design',
      include: true,
    })
    assert.equal(
      render.checkAnswers(view, { reason: '', include: true }).ok,
      false,
      'the reason is still needed',
    )
  })

  it('asks nothing of an undo but the confirmation, and says it holds the approval again', () => {
    const view = render.confirmView({ ...dismiss, kind: 'undismiss-finding' }, doc())
    assert.equal(view.title, 'Undo the dismissal?')
    assert.equal(view.reason, undefined)
    assert.ok(view.text.includes('holds the approval again'))
    assert.deepEqual(render.checkAnswers(view, {}), { ok: true, include: false })
  })

  it('does not name a finding of another pull request’s page', () => {
    const view = render.confirmView(dismiss, doc({ number: 7 }))
    assert.ok(!view.text.includes('The retry runs after the upload'))
  })
})

describe('what the page says of the answer', () => {
  it('shows the command’s sentence for a done dismissal, and the failure with its lead for a refusal', () => {
    const sentence =
      'dismissed F1 (The retry) of acme/api#412 on this Mac only: the next review of it will not hold the approval on it; nothing changes on GitHub until the next review posts; asking for a review of it: queued'
    const done = render.actionOutcome(
      200,
      { ok: true, result: 'done', message: sentence },
      'dismiss-finding',
    )
    assert.equal(done.ok, true)
    assert.ok(done.say.startsWith('dismissed F1'))
    const refused = render.actionOutcome(
      422,
      {
        ok: false,
        result: 'failed',
        message: 'acme/api#412 has no finding F9; `prowlet findings acme/api#412` lists them',
      },
      'dismiss-finding',
    )
    assert.equal(refused.ok, false)
    assert.ok(refused.say.startsWith('Could not do that: acme/api#412 has no finding F9'))
    assert.ok(!refused.say.includes('`'))
  })

  it('says in the window’s words that the findings changed, without a terminal command', () => {
    for (const kind of ['dismiss-finding', 'undismiss-finding']) {
      const out = render.actionOutcome(
        422,
        {
          ok: false,
          result: 'failed',
          message:
            'the findings of acme/api#412 changed since you looked; run `prowlet findings acme/api#412` again',
        },
        kind,
      )
      assert.match(out.say, /changed since you looked/)
      assert.ok(!out.say.includes('prowlet'))
    }
  })

  it('shows the siblings refusal as the command says it', () => {
    const out = render.actionOutcome(
      422,
      {
        ok: false,
        result: 'failed',
        message:
          'F1 (x) of acme/api#412: this dismissal also covers F2, which has the same title in the same file; if that is what you mean, add --include-same-title',
      },
      'dismiss-finding',
    )
    assert.match(out.say, /also covers F2/)
  })
})

describe('the palette', () => {
  const context = (finding: unknown, over: Record<string, unknown> = {}) => ({
    inbox: null,
    tabs: [],
    route: { name: 'pull', repo: 'acme/api', number: 412 },
    pull: doc(),
    selected: null,
    finding,
    ...over,
  })
  const focused = {
    repo: 'acme/api',
    number: '412',
    id: 'F2',
    head: HEAD,
    ref: REF,
    dismissed: false,
  }

  it('offers Dismiss finding for the finding that has focus, and Undo for a dismissed one, each ending in the dialog', () => {
    const item = screens
      .paletteResults(context(focused), '')
      .items.find((i) => i.id === 'action:dismiss-finding')
    assert.equal(item?.label, 'Dismiss finding F2')
    assert.equal(item?.run.kind, 'confirm')
    assert.deepEqual(item?.run.action, {
      kind: 'dismiss-finding',
      repo: 'acme/api',
      number: 412,
      id: 'F2',
      head: HEAD,
      ref: REF,
    })
    const undo = screens
      .paletteResults(context({ ...focused, dismissed: true }), '')
      .items.find((i) => i.id === 'action:undismiss-finding')
    assert.equal(undo?.label, 'Undo dismissal of F2')
  })

  it('offers neither when no finding has focus, or the focused one is of another pull request, or its data is malformed', () => {
    for (const none of [
      null,
      undefined,
      { ...focused, number: '7' },
      { ...focused, ref: 'zz' },
      { ...focused, head: 'x' },
    ]) {
      const ids = screens.paletteResults(context(none), '').items.map((i) => i.id)
      assert.ok(!ids.includes('action:dismiss-finding'), JSON.stringify(none))
      assert.ok(!ids.includes('action:undismiss-finding'))
    }
  })

  it('finds it by typing, and makes no request of its own', () => {
    const items = screens.paletteResults(context(focused), 'dismiss finding').items
    assert.ok(items.some((i) => i.id === 'action:dismiss-finding'))
    const page = readFileSync(join(FOLDER, 'screens.js'), 'utf8')
    assert.equal(/fetch\(/.test(page), false)
  })
})

describe('the page file', () => {
  const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
  const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')

  it('has a required reason field and the same-title box in the one dialog, hidden until a finding action asks', () => {
    assert.match(html, /<div id="confirm-reason-box"[^>]*\bhidden\b/)
    assert.match(html, /<textarea[^>]*\bid="confirm-reason"[^>]*\brequired\b/)
    assert.match(html, /<textarea[^>]*\baria-describedby="confirm-reason-count"/)
    assert.equal(
      /<textarea[^>]*maxlength/i.test(html),
      false,
      'a longer reason is refused, not cut',
    )
    assert.match(html, /<div id="confirm-include-box"[^>]*\bhidden\b/)
    assert.match(html, /<input type="checkbox" id="confirm-include"/)
    assert.match(html, /id="confirm-error"[^>]*role="alert"/)
  })

  it('checks the answers before it closes the dialog, and keeps it open on a refusal', () => {
    assert.match(app, /checkAnswers\(asked\.view/)
    const click = app.slice(app.indexOf("getElementById('confirm-yes').addEventListener"))
    assert.ok(click.indexOf('checkAnswers') < click.indexOf("dialog.close('confirm')"))
    assert.match(click, /if \(!checked\.ok\)[\s\S]{0,200}return/)
  })
})
