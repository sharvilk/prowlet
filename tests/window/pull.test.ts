// The pull request screen from a document like the one /api/pull answers: the finding cards, the pass-by-pass panel,
// the Post button and the one confirmation dialog. Everything is text; nothing from a finding can become markup.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
const NOW = Date.parse('2026-11-25T21:00:00Z')
const HEAD = 'b7d4e90'.padEnd(40, '0')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Pull = {
  pullView(doc: unknown, now: number, tab?: string): Node[]
  findingCard(finding: unknown): Node
  passPanel(detail: unknown): Node
  verdictWords(finding: unknown): string
  clock(ms: number | null): string
  totalWords(ms: number): string
}
type Render = {
  confirmView(
    action: unknown,
    doc?: unknown,
    now?: number,
    today?: unknown,
  ): { title: string; text: string; facts: [string, string][]; confirm: string }
  parseAction(data: unknown): unknown
  actionRequest(action: unknown): { path: string; body: string }
  actionOutcome(status: number, body: unknown, kind: string): { say: string; ok?: boolean }
}
let pull: Pull
let render: Render
before(async () => {
  pull = (await import(pathToFileURL(join(FOLDER, 'pull.js')).href)) as Pull
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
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
const allText = (nodes: Node[]): string => nodes.map(textOf).join('|')

const finding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'f1',
  severity: 'major',
  category: 'correctness',
  file: 'src/uploader.ts',
  line: 57,
  endLine: null,
  title: 'The retry runs after the upload',
  body: 'A failed upload is retried once the file is gone.',
  kept: true,
  foundBy: ['correctness', 'security'],
  verdict: 'confirmed',
  tiebreak: null,
  ...over,
})

const detail = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  jobId: 1,
  headSha: HEAD,
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  postedKind: 'draft',
  reviewedAt: '2026-11-25T20:36:00.000Z',
  model: null,
  costUsd: 0.42,
  costPartial: false,
  outputTokens: 12_345,
  attempt: 1,
  findings: [
    finding(),
    finding({ id: 'f2', severity: 'blocker', title: 'Second', body: '', line: null }),
    finding({ id: 'f3', kept: false, verdict: 'refuted', title: 'A refuted one' }),
  ],
  findingsCut: false,
  passes: [
    { pass: 'trace', ran: true, result: null, durationMs: 37_000, costUsd: 0.2 },
    { pass: 'correctness', ran: true, result: '1 found', durationMs: 48_000, costUsd: null },
    {
      pass: 'security',
      ran: false,
      result: 'not run: no risk files',
      durationMs: null,
      costUsd: null,
    },
  ],
  totalMs: 85_000,
  filesInFull: ['src/uploader.ts'],
  filesDiffOnly: ['docs/guide.md'],
  filesCut: false,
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
  outcomes: [{ kind: 'draft', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
  notifications: [
    {
      id: 9,
      kind: 'draft_ready',
      repo: 'acme/api',
      number: 412,
      title: 'Add retry to the uploader',
      counts: { major: 1 },
      why: 'A blocker was found, so the review was left as a private draft.',
      at: '2026-11-25T20:36:00.000Z',
      ageMs: 24 * 60_000,
      waiting: true,
    },
  ],
  activity: [{ id: 1, at: '2026-11-25T20:36:00.000Z', detail: 'review done, 1 finding' }],
  detail: detail(),
  draft: { reviewId: 5150, headSha: HEAD, jobId: 1 },
  truncated: false,
  ...over,
})

const view = (over: Record<string, unknown> = {}, tab = 'detail'): Node[] =>
  pull.pullView(doc(over), NOW, tab)

describe('the page from a stored review', () => {
  it("shows the title, who wrote it, the head and the state, then the blocks in the design's order", () => {
    const nodes = view()
    const text = allText(nodes)
    assert.ok(text.includes('Add retry to the uploader'))
    assert.ok(text.includes('sam · head b7d4e90 · Finished'))
    const headings = nodesOf(nodes, (n) => n.tag === 'h2').map(textOf)
    assert.deepEqual(headings, [
      'Why it needs you',
      'The draft review',
      'Reviews',
      'What PRowlet did',
      'Notices',
      'History',
      'The review panel3 passes · 1 m 25 s',
      'This review',
      'Files read',
    ])
  })

  it('shows the reason in the words PRowlet stored, with how long it has waited', () => {
    const why = nodesOf(view(), (n) => n.attrs['class'] === 'why')[0]
    assert.ok(why !== undefined)
    assert.ok(
      textOf(why).includes('A blocker was found, so the review was left as a private draft.'),
    )
    assert.ok(textOf(why).includes('Waiting 24 minutes'))
  })

  it('draws the kept findings as cards and the refuted one inside a closed list', () => {
    const nodes = view()
    const [block] = nodesOf(nodes, (n) => n.attrs['class'] === 'panel review-block')
    assert.ok(block)
    const kept = nodesOf(block.children, (n) => n.tag === 'article')
    assert.equal(kept.length, 3, 'two kept cards and the refuted one inside details')
    const details = nodesOf(block.children, (n) => n.tag === 'details')[0]
    assert.ok(details)
    assert.ok(textOf(details).includes('1 finding the verifier refuted'))
    assert.ok(textOf(details).includes('A refuted one'))
    assert.equal(nodesOf(details.children, (n) => n.tag === 'article').length, 1)
  })

  it('says so when the findings come from a newer review than the one that left the draft', () => {
    const same = nodesOf(view(), (n) => n.attrs['aria-labelledby'] === 'review-h')[0]
    assert.ok(same)
    assert.ok(!textOf(same).includes('Findings from the newest review'))
    const other = view({
      detail: detail({ jobId: 2, headSha: 'c'.repeat(40) }),
      draft: { reviewId: 5150, headSha: HEAD, jobId: 1 },
    })
    const block = nodesOf(other, (n) => n.attrs['aria-labelledby'] === 'review-h')[0]
    assert.ok(block)
    assert.ok(textOf(block).includes('Findings from the newest review'))
    assert.ok(
      textOf(block).includes(`commit ${HEAD.slice(0, 7)}`),
      'the draft names its own commit',
    )
  })

  it('has no Post button and a plainer title once the draft is gone', () => {
    const nodes = view({
      draft: null,
      outcomes: [{ kind: 'posted', headSha: HEAD, at: '2026-11-25T20:50:00.000Z' }],
    })
    assert.equal(nodesOf(nodes, (n) => n.attrs['data-action'] === 'post-draft').length, 0)
    assert.ok(
      nodesOf(nodes, (n) => n.tag === 'h2')
        .map(textOf)
        .includes('The review'),
    )
  })

  it('offers Post as a Comment review beside a waiting draft, carrying only the repository and number', () => {
    const [post] = nodesOf(view(), (n) => n.attrs['data-action'] === 'post-draft')
    assert.ok(post)
    assert.equal(post.attrs['data-repo'], 'acme/api')
    assert.equal(post.attrs['data-number'], '412')
    assert.ok(textOf(post).startsWith('Post as a Comment review'))
    assert.equal(post.attrs['data-key'], 'post-draft')
  })

  it('gives every button and link a key, no key twice, with the Post button among them', () => {
    const keys = nodesOf(
      view(),
      (n) => n.tag === 'button' || (n.tag === 'a' && n.attrs['href'] !== undefined),
    ).map((n) => n.attrs['data-key'])
    assert.ok(keys.every((k) => typeof k === 'string' && k !== ''))
    assert.equal(new Set(keys).size, keys.length)
  })

  it('draws nothing of a review when none was kept, and says so in the empty states', () => {
    const nodes = view({ detail: null, draft: null })
    const headings = nodesOf(nodes, (n) => n.tag === 'h2').map(textOf)
    assert.equal(headings.includes('The review panel'), false)
    assert.equal(headings.includes('The draft review'), false)
    assert.equal(headings.includes('Why it needs you'), true)
  })

  it('leaves the Ask tab as it was: one line, no Detail', () => {
    const text = allText(view({}, 'ask'))
    assert.ok(text.includes('Asking about this pull request comes in the next version.'))
    assert.equal(text.includes('The draft review'), false)
  })

  it('shows "next version" on the Ask tab label and nothing the document does not carry', () => {
    const tabs = nodesOf(view(), (n) => n.attrs['role'] === 'tab').map(textOf)
    assert.deepEqual(tabs, ['Detail', 'Asknext version'])
    const text = allText(
      view({ author: null, detail: detail({ costUsd: null, outputTokens: null, attempt: null }) }),
    )
    assert.equal(text.includes('Output tokens'), false)
    assert.equal(text.includes('API-equivalent'), false)
    assert.equal(text.includes('Attempt'), false)
    assert.equal(text.includes('This review'), false)
  })
})

describe('a finding card', () => {
  it('shows the severity word, where it is, who found it, what the verifier said, the title and the explanation', () => {
    const card = pull.findingCard(finding())
    const text = textOf(card)
    assert.ok(text.includes('Major'))
    assert.ok(text.includes('src/uploader.ts:57'))
    assert.ok(text.includes('Correctness, Security · kept by the verifier'))
    assert.ok(text.includes('The retry runs after the upload'))
    assert.ok(text.includes('A failed upload is retried once the file is gone.'))
    assert.ok(String(card.attrs['class']).includes('sev-major'))
  })

  it('words a line range, a finding with no line, and each verdict', () => {
    assert.ok(
      textOf(pull.findingCard(finding({ line: 10, endLine: 14 }))).includes(
        'src/uploader.ts:10-14',
      ),
    )
    assert.ok(!textOf(pull.findingCard(finding({ line: null }))).includes('uploader.ts:'))
    assert.equal(pull.verdictWords({ kept: false, verdict: 'refuted' }), 'refuted by the verifier')
    assert.equal(pull.verdictWords({ kept: true, verdict: 'unsure' }), 'the verifier was unsure')
    assert.equal(
      pull.verdictWords({ kept: true, verdict: 'unverified' }),
      'not put to the verifier',
    )
  })

  it('draws no code excerpt: the record holds none', () => {
    const nodes = nodesOf(
      [pull.findingCard(finding({ excerpt: 'SECRET-CODE' }))],
      (n) => n.tag === 'pre',
    )
    assert.equal(nodes.length, 0)
    assert.equal(
      textOf(pull.findingCard(finding({ excerpt: 'SECRET-CODE' }))).includes('SECRET-CODE'),
      false,
    )
  })

  it('treats hostile text as text: no element, no attribute and no link comes from a finding', () => {
    const hostile = '<img src=x onerror=alert(1)> [click](javascript:alert(1)) </script>'
    const nodes = pull.pullView(
      doc({
        title: hostile,
        author: hostile,
        jobs: [{ id: 1, state: 'done', headSha: hostile, at: '2026-11-25T20:36:00.000Z' }],
        outcomes: [{ kind: 'draft', headSha: hostile, at: '2026-11-25T20:36:00.000Z' }],
        draft: { reviewId: 5150, headSha: hostile },
        detail: detail({
          headSha: hostile,
          findings: [
            finding({ title: hostile, body: hostile, file: hostile, foundBy: ['correctness'] }),
          ],
          passes: [{ pass: 'correctness', ran: true, result: hostile, durationMs: 1, costUsd: 1 }],
          filesInFull: [hostile],
        }),
      }),
      NOW,
    )
    assert.equal(
      nodesOf(nodes, (n) => ['img', 'script', 'iframe', 'style'].includes(n.tag)).length,
      0,
    )
    const hrefs = nodesOf(nodes, (n) => typeof n.attrs['href'] === 'string').map(
      (n) => n.attrs['href'],
    )
    assert.ok(hrefs.every((h) => typeof h === 'string' && /^(#\/|https:\/\/github\.com\/)/.test(h)))
    assert.ok(allText(nodes).includes(hostile))
    assert.ok(allText(nodes).includes(`commit ${hostile.slice(0, 7)}`))
  })
})

describe('the pass-by-pass panel', () => {
  it('has one row per recorded pass with its result, time and cost, then the gate and the decision', () => {
    const panel = pull.passPanel(detail())
    const rows = nodesOf([panel], (n) => n.tag === 'li').map((n) => n.children.map(textOf))
    assert.deepEqual(rows, [
      ['1', 'Trace', '', '0:37$0.20'],
      ['2', 'Correctness', '1 found', '0:48'],
      ['3', 'Security', 'not run: no risk files', '–'],
    ])
    const gate = nodesOf([panel], (n) => n.attrs['class'] === 'gate')[0]
    assert.ok(gate)
    assert.ok(textOf(gate).startsWith('GATE · REVISE'))
    assert.ok(textOf(gate).includes('A finding above a nit stood after the verifier'))
    assert.ok(textOf(gate).includes('Left a private draft for you.'))
    assert.ok(
      nodesOf([panel], (n) => n.tag === 'h2')
        .map(textOf)[0]
        ?.includes('3 passes · 1 m 25 s'),
    )
  })

  it('says so when no pass was recorded, and leaves the total out when no time was', () => {
    const panel = pull.passPanel(detail({ passes: [], totalMs: null }))
    assert.ok(textOf(panel).includes('No pass of this review was recorded.'))
    assert.ok(!textOf(panel).includes(' · 0'))
  })

  it('words the gate for each case and decision', () => {
    assert.ok(
      textOf(pull.passPanel(detail({ gate: 'PASS', reasons: [], postedKind: 'comment' }))).includes(
        'Posted a Comment review.',
      ),
    )
    assert.ok(
      textOf(
        pull.passPanel(
          detail({ gate: 'STOP', reasons: ['diff_truncated'], postedKind: 'nothing' }),
        ),
      ).includes('Also: the diff was cut.'),
    )
  })

  it('formats times as minutes and seconds', () => {
    assert.equal(pull.clock(37_000), '0:37')
    assert.equal(pull.clock(247_000), '4:07')
    assert.equal(pull.clock(null), '–')
    assert.equal(pull.totalWords(247_000), '4 m 7 s')
    assert.equal(pull.totalWords(9_000), '9 s')
  })
})

describe('the one confirmation dialog', () => {
  const action = { kind: 'post-draft', repo: 'acme/api', number: 412 }

  it('asks the question in plain words with the facts the page knows, and never offers an approval', () => {
    const view = render.confirmView(action, doc(), NOW)
    assert.equal(view.title, 'Post the draft?')
    assert.equal(
      view.text,
      "Post this draft review on acme/api#412? It posts PRowlet's draft and any comments you added to it on GitHub, as a Comment review from your account; it never approves.",
    )
    assert.equal(view.confirm, 'Post the draft')
    assert.deepEqual(
      view.facts.map(([label]) => label),
      ['Commit', 'Findings', 'Posts as', 'Checked first'],
    )
    assert.deepEqual(view.facts[0], ['Commit', 'b7d4e90'])
    assert.deepEqual(view.facts[1], ['Findings', '2'])
  })

  it("takes the Commit from the draft and labels findings that are another review's", () => {
    const other = 'c'.repeat(40)
    const view = render.confirmView(
      action,
      doc({ detail: detail({ jobId: 2, headSha: other }) }),
      NOW,
    )
    assert.deepEqual(view.facts[0], ['Commit', HEAD.slice(0, 7)])
    assert.deepEqual(view.facts[1], ['Findings', '2 (from the newest review)'])
  })

  it('leaves out a fact it has no document for', () => {
    const view = render.confirmView(action, null, NOW)
    assert.deepEqual(
      view.facts.map(([label]) => label),
      ['Posts as', 'Checked first'],
    )
    const other = render.confirmView(action, doc({ number: 7 }), NOW)
    assert.deepEqual(
      other.facts.map(([label]) => label),
      ['Posts as', 'Checked first'],
    )
  })

  it('gives Review again its commit and its last cost, and Dismiss and Pause the same shape', () => {
    const again = render.confirmView({ ...action, kind: 'review-again' }, doc(), NOW)
    assert.deepEqual(again.facts[0], ['Latest commit', 'b7d4e90 · reviewed 24 minutes ago'])
    assert.deepEqual(again.facts.at(-1), ['Last review used', '$0.42 at API prices'])
    assert.equal(render.confirmView({ ...action, kind: 'dismiss' }, doc(), NOW).title, 'Dismiss?')
    const capped = render.confirmView({ ...action, kind: 'review-again' }, doc(), NOW, {
      reviews: 12,
      dailyCap: 40,
    })
    assert.deepEqual(capped.facts[2], ['Uses', "one review of today's 40 (12 started so far)"])
    for (const none of [null, { reviews: 12, dailyCap: null }]) {
      const view = render.confirmView({ ...action, kind: 'review-again' }, doc(), NOW, none)
      assert.ok(!view.facts.some(([label]) => label === 'Uses'))
    }
    assert.deepEqual(render.confirmView({ kind: 'pause' }).facts, [])
    assert.ok(Array.isArray(render.confirmView({ kind: 'resume' }).facts))
  })

  it('checks a Post button again before anything is asked, and builds its one path from the checked parts', () => {
    assert.deepEqual(
      render.parseAction({ action: 'post-draft', repo: 'acme/api', number: '412' }),
      action,
    )
    for (const bad of [
      { action: 'post-draft' },
      { action: 'post-draft', repo: 'acme/api', number: '0' },
      { action: 'post-draft', repo: '../x', number: '1' },
      { action: 'post-draft', repo: 'acme/api', number: '4 12' },
    ]) {
      assert.equal(render.parseAction(bad), null, JSON.stringify(bad))
    }
    assert.deepEqual(render.actionRequest(action), {
      path: '/api/post-draft/acme/api/412',
      body: '{}',
    })
  })

  it("shows the window's own sentence for a post and the command's sentence for a refusal", () => {
    assert.equal(
      render.actionOutcome(
        200,
        {
          ok: true,
          result: 'done',
          message: 'posted the draft on acme/api#412 as a Comment review (commit b7d4e90)',
        },
        'post-draft',
      ).say,
      'Posted the draft as a Comment review.',
    )
    assert.equal(
      render.actionOutcome(
        422,
        {
          ok: false,
          result: 'failed',
          message: 'the pull request has a newer commit than the draft; review it again instead',
        },
        'post-draft',
      ).say,
      'Could not do that: the pull request has a newer commit than the draft; review it again instead',
    )
  })

  it('is one dialog in the page: a title, the question, a facts list, Cancel and the action, drawn with text only', () => {
    const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')
    for (const id of [
      'confirm-title',
      'confirm-text',
      'confirm-facts',
      'confirm-yes',
      'confirm-no',
    ]) {
      assert.equal(html.split(`id="${id}"`).length, 2, id)
    }
    // The one confirmation, and the palette, which only ever hands an action to it.
    assert.equal((html.match(/<dialog id="confirm"/g) ?? []).length, 1)
    assert.equal((html.match(/<dialog/g) ?? []).length, 2)
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.ok(app.includes("getElementById('confirm-title').textContent = view.title"))
    assert.ok(app.includes('detail.textContent = value'))
    assert.equal(/innerHTML|insertAdjacentHTML/.test(app), false)
    assert.ok(
      app.includes("dialog.addEventListener('close'"),
      'focus goes back to the opening button',
    )
  })
})

describe('a pull request whose head moved during the review', () => {
  const EARLIER = 'a1c2e3f'.padEnd(40, '0')
  const story = {
    head: HEAD,
    state: {
      label: 'The new commit b7d4e90 is waiting for you',
      next: 'PRowlet reviews it when you ask.',
      review: true,
    },
    review: {
      line: 'Posted nothing: the author pushed a new commit while PRowlet was reviewing. Not approved: 1 blocker',
      commit: EARLIER,
      moved: true,
    },
    happened: 'PRowlet left it for you on commit a1c2e3f.',
    next: 'PRowlet reviews it when you ask.',
  }
  const movedView = (over: Record<string, unknown> = {}): Node[] =>
    view({
      story,
      jobs: [
        { id: 2, state: 'backlog', headSha: HEAD, at: '2026-11-25T20:50:00.000Z', failure: null },
      ],
      draft: null,
      detail: detail({
        headSha: EARLIER,
        postedKind: 'nothing',
        counts: { blocker: 1, minor: 1, nit: 2 },
        findings: [
          finding({ id: 'b', severity: 'blocker', title: 'Blocker first' }),
          finding({ id: 'm', severity: 'minor', title: 'A minor' }),
          finding({ id: 'n1', severity: 'nit', title: 'Nit one' }),
          finding({ id: 'n2', severity: 'nit', title: 'Nit two' }),
        ],
      }),
      notifications: [
        {
          id: 9,
          kind: 'needs_you',
          repo: 'acme/api',
          number: 412,
          title: 'Add retry to the uploader',
          counts: null,
          why: 'The pull request changed after the review read it, so it needs a fresh look.',
          commit: EARLIER,
          at: '2026-11-25T20:36:00.000Z',
          ageMs: 24 * 60_000,
          waiting: true,
        },
      ],
      ...over,
    })

  it('shows the item from the earlier commit with its reason and that commit', () => {
    const why = textOf(nodesOf(movedView(), (n) => n.attrs['class'] === 'why')[0] as Node)
    assert.ok(why.includes('needs a fresh look'))
    assert.ok(why.includes('On commit a1c2e3f (an earlier commit).'))
  })

  it('opens the review with the outcome, the commit read, and that the pull request moved on', () => {
    const nodes = movedView()
    const line = textOf(nodesOf(nodes, (n) => n.attrs['class'] === 'outcome-line')[0] as Node)
    assert.ok(line.startsWith('Posted nothing: the author pushed a new commit'))
    assert.ok(line.includes('reviewed commit a1c2e3f'))
    assert.ok(allText(nodes).includes('newer commit, b7d4e90'))
  })

  it('counts by severity above the list, worst first, with the nits folded', () => {
    const nodes = movedView()
    assert.equal(
      textOf(nodesOf(nodes, (n) => n.attrs['class'] === 'counts-line')[0] as Node),
      '1 blocker · 1 minor · 2 nits',
    )
    const titles = nodesOf(nodes, (n) => n.tag === 'h3').map(textOf)
    assert.deepEqual(titles.slice(0, 2), ['Blocker first', 'A minor'])
    const folded = nodesOf(
      nodes,
      (n) => n.tag === 'details' && String(n.attrs['class']).includes('nit-list'),
    )
    assert.equal(folded.length, 1)
    assert.ok(textOf(folded[0] as Node).startsWith('2 nits'))
  })

  it('says in the header what the state means and what to do', () => {
    const text = allText(movedView())
    assert.ok(text.includes('The new commit b7d4e90 is waiting for you'))
    assert.ok(text.includes('PRowlet reviews it when you ask.'))
    assert.ok(nodesOf(movedView(), (n) => n.attrs['data-key'] === 'review-pull').length > 0)
  })

  it('says what happened and what comes next when nothing waits', () => {
    const text = allText(movedView({ notifications: [] }))
    assert.ok(
      text.includes('Nothing is waiting on you here. PRowlet left it for you on commit a1c2e3f.'),
    )
  })
})
