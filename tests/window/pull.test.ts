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
  pullView(doc: unknown, now: number, tab?: string, ask?: unknown, inbox?: unknown): Node[]
  findingCard(finding: unknown, hold?: unknown, repo?: string | null): Node
  passPanel(detail: unknown): Node
  summaryLine(detail: unknown): string
  verdictWords(finding: unknown): string
  totalWords(ms: number): string
}
type Render = {
  setServiceRunning(running: boolean): boolean
  setConnectionLost(lost: boolean): boolean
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
  counts: { major: 1, blocker: 1 },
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
      commit: HEAD,
      counts: { major: 1 },
      why: 'A blocker was found, so the review was left as a private draft.',
      at: '2026-11-25T20:36:00.000Z',
      ageMs: 24 * 60_000,
      waiting: true,
    },
  ],
  activity: [
    {
      id: 1,
      at: '2026-11-25T20:36:00.000Z',
      kind: 'review_done',
      detail: 'review done, 1 finding',
    },
  ],
  detail: detail(),
  draft: { reviewId: 5150, headSha: HEAD, jobId: 1 },
  truncated: false,
  ...over,
})

const view = (over: Record<string, unknown> = {}, tab = 'detail'): Node[] =>
  pull.pullView(doc(over), NOW, tab)

/** The facts under the pull request's title, each as it reads, without the chips before them. */
const factsOf = (nodes: Node[]): string =>
  nodesOf(nodes, (n) => n.attrs['class'] === 'meta facts')
    .flatMap((p) => p.children)
    .filter(
      (n) =>
        typeof n !== 'string' &&
        n.attrs['class'] !== 'tag' &&
        !String(n.attrs['class']).startsWith('tag '),
    )
    .map((n) => textOf(n as Node))
    .join(' · ')

describe('the page from a stored review', () => {
  it("shows the title, who wrote it, the head and the state, then the blocks in the design's order", () => {
    const nodes = view()
    const text = allText(nodes)
    assert.ok(text.includes('Add retry to the uploader'))
    assert.ok(factsOf(nodes).startsWith('sam · head b7d4e90 · waiting 24 m'), factsOf(nodes))
    const headings = nodesOf(nodes, (n) => n.tag === 'h2').map(textOf)
    assert.deepEqual(headings, [
      'Add retry to the uploader',
      'Why it needs you',
      'The draft review',
      'Timeline',
      'How it was read',
      'Files read',
    ])
    assert.equal(nodesOf(nodes, (n) => n.attrs['aria-label'] === 'This review').length, 1)
  })

  it('marks a file only the reading pass opened as opened, not reviewed, and the rest as diff only', () => {
    const nodes = view({
      detail: detail({
        filesDiffOnly: ['docs/guide.md', 'src/b.ts'],
        filesOpenedOnly: ['docs/guide.md'],
      }),
    })
    const rows = nodesOf(nodes, (n) => n.tag === 'li').map(textOf)
    assert.ok(rows.includes('docs/guide.md opened, not reviewed'), rows.join('|'))
    assert.ok(rows.includes('src/b.ts diff only'), rows.join('|'))
  })

  it('shows the reason in the words PRowlet stored, with how long it has waited', () => {
    const why = nodesOf(view(), (n) => n.attrs['class'] === 'why')[0]
    assert.ok(why !== undefined)
    assert.ok(
      textOf(why).includes('A blocker was found, so the review was left as a private draft.'),
    )
    assert.ok(factsOf(view()).includes('waiting 24 m'))
  })

  it('draws the kept findings as cards and the refuted one inside a closed list', () => {
    const nodes = view()
    const [block] = nodesOf(nodes, (n) => n.attrs['class'] === 'panel review-block')
    assert.ok(block)
    const kept = nodesOf(block.children, (n) => n.tag === 'article')
    assert.equal(kept.length, 3, 'two kept cards and the refuted one inside details')
    const details = nodesOf(block.children, (n) => n.tag === 'details')[0]
    assert.ok(details)
    assert.ok(textOf(details).includes('1 finding that did not hold up'))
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

  it('draws the conversation on the Ask tab, and no Review', () => {
    const text = allText(view({}, 'ask'))
    assert.ok(text.includes('Uses your Claude seat'))
    assert.equal(text.includes('The draft review'), false)
  })

  it('labels the tabs plainly and draws nothing the document does not carry', () => {
    const tabs = nodesOf(view(), (n) => n.attrs['role'] === 'tab').map(textOf)
    assert.deepEqual(tabs, ['Review', 'Ask'])
    const text = allText(
      view({ author: null, detail: detail({ costUsd: null, outputTokens: null, attempt: null }) }),
    )
    assert.equal(text.includes('Output tokens'), false)
    assert.equal(text.includes('at API prices'), false)
    assert.equal(text.includes('Attempt'), false)
    assert.equal(text.includes('This review'), false)
  })
})

describe('a finding card', () => {
  it('says what would fix it after the explanation, as text and never as markup', () => {
    const hostile = '<img src=x onerror=alert(1)> [x](javascript:alert(1)) @someone'
    const card = pull.findingCard(finding({ fix: hostile }))
    assert.ok(textOf(card).includes(`What would fix it: ${hostile}`))
    assert.equal(nodesOf([card], (n) => n.tag === 'img' || n.tag === 'a').length, 0)
    for (const fix of [undefined, '', 7]) {
      assert.ok(!textOf(pull.findingCard(finding({ fix }))).includes('What would fix it'))
    }
  })

  it('shows the severity word, where it is, who found it, what the verifier said, the title and the explanation', () => {
    const card = pull.findingCard(finding())
    const text = textOf(card)
    assert.ok(text.includes('Major'))
    assert.ok(text.includes('src/uploader.ts:57'))
    assert.ok(text.includes('Correctness, Security · checked and confirmed'))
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
    assert.equal(pull.verdictWords({ kept: false, verdict: 'refuted' }), 'checked and ruled out')
    assert.equal(pull.verdictWords({ kept: true, verdict: 'unsure' }), 'checked, not sure')
    assert.equal(pull.verdictWords({ kept: true, verdict: 'unverified' }), 'not double-checked')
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
      ['1', 'Trace', '', '37 s$0.20', ''],
      ['2', 'Correctness', '1 found', '48 s', ''],
      ['3', 'Security', 'not run: no risk files', '–', ''],
    ])
    const gate = nodesOf([panel], (n) => n.attrs['class'] === 'gate')[0]
    assert.ok(gate)
    assert.ok(textOf(gate).startsWith('Gate: Left to you'))
    assert.ok(
      textOf(gate).includes('After the last check, at least one finding was more than a nit'),
    )
    assert.ok(textOf(gate).includes('Left you a private draft.'))
    assert.ok(textOf(panel).includes('3 passes · 1 m 25 s'))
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
})

describe('the one confirmation dialog', () => {
  const action = { kind: 'post-draft', repo: 'acme/api', number: 412 }

  it('never says that nothing was written while a request for changes may stand on GitHub', () => {
    const sent = detail({
      gate: 'REVISE',
      reasons: [],
      postedKind: 'nothing',
      requestUnconfirmed: true,
    })
    const panel = textOf(pull.passPanel(sent))
    for (const said of [panel, pull.summaryLine(sent)]) {
      assert.match(said, /May have requested changes; PRowlet has not confirmed it yet/)
      assert.doesNotMatch(said, /Wrote nothing|Left to you/)
    }
    assert.match(panel, /Gate: Not confirmed/)
    const none = detail({ gate: 'REVISE', reasons: [], postedKind: 'nothing' })
    assert.match(pull.summaryLine(none), /Wrote nothing on GitHub/)
  })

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
    const summary = textOf(nodesOf(nodes, (n) => n.attrs['class'] === 'summary-line')[0] as Node)
    assert.ok(
      summary.startsWith('1 blocker · 1 minor · 2 nits · 2 files read · something needs fixing'),
    )
    const titles = nodesOf(nodes, (n) => n.tag === 'h3').map(textOf)
    assert.deepEqual(
      titles.filter((t) => t.includes('Blocker') || t.includes('minor') || t.includes('Nit')),
      ['Blocker first', 'A minor', 'Nit one', 'Nit two'],
    )
    const folded = nodesOf(
      nodes,
      (n) => n.tag === 'details' && String(n.attrs['class']).includes('sev-nit'),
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
    assert.ok(text.includes('Nothing is waiting on you here.'))
    assert.ok(text.includes('a1c2e3f'))
  })
})

describe('the page kept readable', () => {
  it('shows the first sentence of a finding and keeps the whole explanation behind "Show explanation"', () => {
    const card = pull.findingCard(
      finding({ body: 'The retry runs after the upload. A second sentence with more.' }),
    )
    const preview = nodesOf([card], (n) => n.attrs['class'] === 'finding-body')[0]
    assert.equal(textOf(preview as Node), 'The retry runs after the upload.')
    const folded = nodesOf([card], (n) => n.tag === 'details' && n.attrs['class'] === 'explain')[0]
    assert.ok(textOf(folded as Node).startsWith('Show explanation'))
    assert.ok(textOf(folded as Node).includes('A second sentence with more.'))
    const short = pull.findingCard(finding({ body: 'One sentence only.' }))
    assert.equal(nodesOf([short], (n) => n.tag === 'details').length, 0)
  })

  it('groups the findings by severity: blockers and majors open, minors and nits folded with their count', () => {
    const nodes = view({
      detail: detail({
        findings: [
          finding({ id: 'a', severity: 'blocker', title: 'B' }),
          finding({ id: 'b', severity: 'major', title: 'M' }),
          finding({ id: 'c', severity: 'minor', title: 'm1' }),
          finding({ id: 'd', severity: 'minor', title: 'm2' }),
          finding({ id: 'e', severity: 'nit', title: 'n1' }),
        ],
      }),
    })
    const open = nodesOf(
      nodes,
      (n) => n.tag === 'section' && String(n.attrs['class']).startsWith('sev-group'),
    )
    assert.deepEqual(
      open.map((n) => textOf((n.children[0] ?? '') as Node)),
      ['1 blocker', '1 major'],
    )
    const folded = nodesOf(
      nodes,
      (n) => n.tag === 'details' && String(n.attrs['class']).includes('folded'),
    )
    assert.deepEqual(
      folded.map((n) => textOf((n.children[0] ?? '') as Node)),
      ['2 minors', '1 nit'],
    )
    const files = nodesOf(nodes, (n) => n.attrs['class'] === 'file-head')
    assert.equal(files.length, 0, 'one file: no file heading')
  })

  it('puts Dismiss on the card of the finding itself, once, and keeps no second list for it', () => {
    const nodes = view({
      detail: detail({ findings: [finding({ id: 'rec-1', severity: 'major', holdId: 'F1' })] }),
      findings: {
        head: HEAD,
        gone: [],
        holding: [
          {
            id: 'F1',
            ref: 'r1',
            severity: 'major',
            path: 'src/uploader.ts',
            title: 'The retry runs after the upload',
            security: false,
            dismissed: null,
            raised: null,
          },
        ],
      },
    })
    const buttons = nodesOf(
      nodes,
      (n) => n.attrs['data-action'] === 'dismiss-finding' && n.attrs['data-remember'] === undefined,
    )
    assert.equal(buttons.length, 1)
    // beside it, once, the button that also keeps the reason as a note
    const remember = nodesOf(nodes, (n) => n.attrs['data-remember'] === 'yes')
    assert.equal(remember.length, 1)
    assert.equal(remember[0]?.attrs['data-action'], 'dismiss-finding')
    assert.equal(remember[0]?.attrs['data-finding'], 'F1')
    assert.equal(textOf(remember[0] as Node).startsWith('Remember this'), true)
    const cards = nodesOf(nodes, (n) => n.attrs['data-finding-card'] === 'F1')
    assert.equal(cards.length, 1)
    assert.equal(nodesOf(nodes, (n) => n.attrs['class'] === 'panel holding-block').length, 0)
  })

  it('draws a bar beside each pass and lists the files behind one closed line', () => {
    const nodes = view()
    assert.equal(nodesOf(nodes, (n) => n.attrs['class'] === 'vbar tone-amber').length, 1)
    const [list] = nodesOf(nodes, (n) => n.attrs['class'] === 'file-list')
    assert.ok(list)
    assert.equal(list.attrs['open'], undefined)
    assert.ok(textOf(list).startsWith('List the files'))
  })

  it('opens with one summary line', () => {
    const line = textOf(nodesOf(view(), (n) => n.attrs['class'] === 'summary-line')[0] as Node)
    assert.ok(line.includes('something needs fixing'))
    assert.ok(line.includes('3 passes'))
    assert.equal(line.includes('1 m 25 s'), false, 'the sum of the passes is not the time it took')
  })

  it('keeps every record in one timeline behind "Everything recorded", under the course of the review', () => {
    const activity = Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      at: new Date(NOW - (i + 1) * 60_000).toISOString(),
      detail: `history ${i + 1}`,
    }))
    const nodes = view({ activity })
    const timeline = nodesOf(nodes, (n) => n.tag === 'ul' && n.attrs['class'] === 'rows timeline')
    assert.equal(timeline[0]?.children.length, 10)
    const more = nodesOf(
      nodes,
      (n) => n.tag === 'details' && n.attrs['class'] === 'timeline-more',
    )[0]
    assert.ok(textOf(more as Node).startsWith('Everything recorded, 10'))
    assert.ok(allText(nodes).includes('history 9'), 'every record stays in the page')
  })

  it('labels a dry-run notice and a dry-run review', () => {
    const nodes = view({
      jobs: [
        {
          id: 1,
          state: 'done',
          headSha: HEAD,
          at: '2026-11-25T20:36:00.000Z',
          failure: null,
          attempts: 1,
          dry: true,
        },
      ],
    })
    assert.ok(allText(nodes).includes('dry run, nothing posted'))
  })

  const pending = (story: Record<string, unknown>, jobs: unknown[]): string =>
    allText(view({ detail: null, draft: null, notifications: [], story, jobs }))
  it('says why there is no review yet: reviewing, queued, failed, never reviewed', () => {
    const base = { head: HEAD, state: null, review: null, happened: 'h.', next: 'n.' }
    const job = {
      id: 1,
      headSha: HEAD,
      at: '2026-11-25T20:36:00.000Z',
      failure: null,
      attempts: 0,
      dry: false,
    }
    assert.ok(
      pending(
        { ...base, pending: 'Reviewing now. The result appears here when the review finishes.' },
        [{ ...job, state: 'reviewing' }],
      ).includes('Each pass is recorded when the review ends'),
    )
    assert.ok(
      pending(
        {
          ...base,
          pending: 'It ran out of time. It was tried 2 times.',
        },
        [{ ...job, state: 'failed', failure: 'it ran out of time', attempts: 2 }],
      ).includes('It was tried 2 times.'),
    )
    assert.ok(
      pending({ ...base, pending: 'PRowlet has not reviewed this pull request yet.' }, []).includes(
        'has not reviewed this pull request yet',
      ),
    )
    // in line, what happened so far says it
    assert.ok(
      pending(
        {
          ...base,
          pending: 'No review has been kept for this commit yet.',
          happened: 'PRowlet has not reviewed it yet.',
        },
        [{ ...job, state: 'queued' }],
      ).includes('PRowlet has not reviewed it yet.'),
    )
  })

  it('merges the rows of one event into one timeline row, with the time in its own column', () => {
    const nodes = view()
    const rows = nodesOf(nodes, (n) => n.attrs['class'] === 'tl-row')
    assert.equal(rows.length, 1)
    const text = textOf(rows[0] as Node)
    assert.ok(text.includes('Finished'))
    assert.ok(text.includes('Left a private draft'))
    // the "Draft ready" notice only repeats the outcome of the same event
    assert.equal(text.includes('Draft ready'), false)
    assert.equal(nodesOf(rows, (n) => n.tag === 'time').length, 1)
  })

  it('names why a review failed once, on the review card, and leaves the timeline to name only the event', () => {
    const reason = 'It could not be prepared for review (see prowlet log). It was tried 2 times.'
    const nodes = view({
      detail: null,
      draft: null,
      notifications: [],
      activity: [],
      outcomes: [],
      jobs: [
        {
          id: 1,
          state: 'failed',
          headSha: HEAD,
          at: '2026-11-25T20:36:00.000Z',
          failure: 'could not be prepared for review (see `prowlet log`)',
          attempts: 2,
          dry: false,
        },
      ],
      story: {
        head: HEAD,
        state: {
          label: 'The review of b7d4e90 failed',
          next: 'Review again tries it again.',
          review: true,
        },
        review: null,
        pending: reason,
        happened: 'h.',
        next: 'n.',
      },
    })
    const text = allText(nodes)
    assert.equal(text.split('could not be prepared').length - 1, 1)
    assert.equal(text.includes('`'), false)
    assert.ok(text.includes('tried 2 times'))
  })

  it('says a private draft still waits when nothing else does, and gives the next step of a waiting item', () => {
    const quiet = allText(view({ notifications: [] }))
    assert.ok(quiet.includes('a private draft on commit'))
    assert.ok(quiet.includes('Post it here'))
    assert.ok(allText(view()).includes('Open the draft on GitHub to edit and send it'))
  })
})

describe('a private draft with nothing in it', () => {
  const emptyDoc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    detail: detail({ findings: [finding({ kept: false, verdict: 'refuted' })], counts: {} }),
    notifications: [
      {
        id: 9,
        kind: 'draft_ready',
        repo: 'acme/api',
        number: 412,
        title: 'Add retry to the uploader',
        commit: HEAD,
        counts: null,
        why: null,
        at: '2026-11-25T20:36:00.000Z',
        ageMs: 24 * 60_000,
        waiting: true,
      },
    ],
    ...over,
  })

  it('says why it needs the owner: PRowlet found nothing, so post the empty review or dismiss it', () => {
    const text = allText(view(emptyDoc()))
    assert.ok(text.includes('PRowlet found nothing to flag, so its private draft is empty.'))
    assert.ok(text.includes('Post the empty review here, or dismiss it.'))
    assert.equal(text.includes('left a private draft for you'), false)
    assert.equal(text.includes('to edit and send it'), false)
  })

  it('says the same when the draft is the only thing that waits', () => {
    const text = allText(view(emptyDoc({ notifications: [] })))
    assert.ok(text.includes('PRowlet found nothing to flag, so its private draft is empty.'))
  })

  it('reads the counts of findings that stood, not the list the page was sent, which can be cut', () => {
    const text = allText(
      view(emptyDoc({ detail: detail({ findings: [], findingsCut: true, counts: { major: 3 } }) })),
    )
    assert.equal(text.includes('found nothing to flag'), false)
  })

  it('offers no Dismiss in the sentence when nothing waits, because the page has none', () => {
    const text = allText(view(emptyDoc({ notifications: [] })))
    assert.ok(text.includes('Post the empty review here.'))
    assert.equal(text.includes('dismiss it'), false)
  })

  it('keeps the usual sentences for a draft that has findings', () => {
    const text = allText(view())
    assert.equal(text.includes('found nothing to flag'), false)
  })
})

describe('Review again on the page', () => {
  const reviewButtons = (over: Record<string, unknown>): number =>
    nodesOf(view(over), (n) => n.attrs['data-key'] === 'review-pull').length

  it('is offered by default and hidden when the story says it cannot run', () => {
    assert.equal(reviewButtons({ story: { head: HEAD, canReview: true } }), 1)
    assert.equal(reviewButtons({ story: { head: HEAD, canReview: false, ended: 'merged' } }), 0)
  })
})

describe('the timeline says each event once', () => {
  const rowsOf = (over: Record<string, unknown>): string[] =>
    nodesOf(view(over), (n) => n.attrs['class'] === 'tl-row').map((n) =>
      textOf(n).replace(/^.*?ago/, ''),
    )
  const base = {
    detail: null,
    draft: null,
    activity: [],
    story: null,
  }
  const notice = (kind: string): Record<string, unknown> => ({
    id: 3,
    kind,
    commit: HEAD,
    dry: false,
    waiting: false,
    why: null,
    counts: null,
    at: '2026-11-25T20:36:00.000Z',
  })

  it('does not follow "Approved on GitHub" with "Approved"', () => {
    const [row] = rowsOf({
      ...base,
      outcomes: [{ kind: 'approved', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      notifications: [notice('approved')],
    })
    assert.ok((row ?? '').includes('Approved on GitHub'))
    assert.equal((row ?? '').match(/Approved/g)?.length, 1)
  })

  it('does not follow "Posted a comment review" with "Comment posted"', () => {
    const [row] = rowsOf({
      ...base,
      outcomes: [{ kind: 'posted', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      notifications: [notice('posted')],
    })
    assert.ok((row ?? '').includes('Posted a comment review'))
    assert.equal((row ?? '').includes('Comment posted'), false)
  })

  it('does not follow a failed job with "Review failed"', () => {
    const [row] = rowsOf({
      ...base,
      outcomes: [],
      jobs: [
        {
          id: 1,
          state: 'failed',
          headSha: HEAD,
          at: '2026-11-25T20:36:00.000Z',
          failure: null,
          attempts: 2,
          dry: false,
        },
      ],
      notifications: [notice('failed')],
    })
    assert.ok((row ?? '').includes('Failed'))
    assert.equal((row ?? '').includes('Review failed'), false)
  })

  it('keeps a history line that says something no other row of the event does', () => {
    const line = 'the head moved after PRowlet approved: its approval was dismissed'
    const rows = rowsOf({
      ...base,
      outcomes: [],
      notifications: [],
      jobs: [
        {
          id: 1,
          state: 'done',
          headSha: HEAD,
          at: '2026-11-25T20:36:00.000Z',
          dry: false,
          attempts: 0,
        },
      ],
      activity: [
        { id: 2, at: '2026-11-25T20:36:30.000Z', kind: 'head_move', detail: line },
        { id: 3, at: '2026-11-25T20:36:20.000Z', kind: 'review_done', detail: 'review done' },
      ],
    })
    assert.equal(rows.length, 2)
    assert.ok(rows.some((r) => r.includes(line)))
    assert.equal(
      rows.some((r) => r.includes('review done')),
      false,
    )
  })

  it('keeps a notice that says something the rest of the event does not', () => {
    const [row] = rowsOf({
      ...base,
      outcomes: [{ kind: 'approved', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      notifications: [notice('reminder')],
    })
    assert.ok((row ?? '').includes('Reminder'))
  })
})

describe('the header of a page that has a waiting item and a review state', () => {
  const state = {
    label: 'The new commit c0ffee1 is waiting for you',
    next: 'PRowlet reviews it when you ask.',
    review: true,
  }
  it('shows one chip for what waits and the state as its own sentence', () => {
    const nodes = view({
      story: {
        head: HEAD,
        state,
        review: null,
        pending: null,
        held: null,
        notRun: false,
        happened: 'h.',
        next: 'n.',
      },
    })
    const chips = nodesOf(nodes, (n) => String(n.attrs['class'] ?? '').startsWith('tag ')).map(
      textOf,
    )
    assert.equal(chips.length, 1)
    assert.ok(chips[0]?.startsWith('Draft ready'))
    const line = nodesOf(nodes, (n) => String(n.attrs['class'] ?? '').includes('state-line')).map(
      textOf,
    )
    assert.deepEqual(line, [
      'The new commit c0ffee1 is waiting for you. PRowlet reviews it when you ask.',
    ])
  })
})

describe('a page where nothing waits and a review is pending, held or dropped', () => {
  const quiet = (story: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    allText(
      view({
        detail: null,
        draft: null,
        notifications: [],
        activity: [],
        outcomes: [],
        story: {
          head: HEAD,
          state: null,
          review: null,
          pending: null,
          held: null,
          notRun: false,
          happened: 'PRowlet has not reviewed it yet.',
          next: 'n.',
          ...story,
        },
        ...over,
      }),
    )

  it('says what PRowlet last did, not only that nothing waits', () => {
    const text = quiet({
      state: { label: 'Queued for review', next: 'PRowlet starts it on its turn.', review: false },
      pending: 'No review has been kept for this commit yet.',
    })
    assert.ok(text.includes('PRowlet has not reviewed it yet.'))
    assert.ok(text.includes('Nothing is waiting on you here.'))
  })

  it('shows a held approval once, on the review card, not again under "Why it needs you"', () => {
    const reason = 'The approval was held back because a file was not read in full.'
    const text = allText(
      view({
        notifications: [],
        draft: null,
        outcomes: [{ kind: 'posted', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
        story: {
          head: HEAD,
          state: null,
          review: { line: 'Posted a Comment', commit: HEAD, moved: false },
          pending: null,
          held: reason,
          notRun: false,
          happened: 'PRowlet posted a Comment on commit a1c2e3f.',
          next: 'n.',
        },
      }),
    )
    assert.equal(text.split(reason).length - 1, 1)
  })

  it('still says a merged pull request is merged when a held approval or a pending review is shown', () => {
    const text = quiet({
      held: 'The approval was held back.',
      ended: 'merged',
      next: 'The pull request is merged, so nothing more happens.',
    })
    assert.ok(text.includes('The pull request is merged, so nothing more happens.'))
  })

  it('gives a dropped job its reason in the timeline', () => {
    const text = allText(
      view({
        detail: null,
        draft: null,
        notifications: [],
        activity: [],
        outcomes: [],
        jobs: [
          {
            id: 1,
            state: 'dropped',
            headSha: HEAD,
            at: '2026-11-25T20:36:00.000Z',
            failure: 'The pull request was closed',
            attempts: 0,
            dry: false,
          },
        ],
        story: null,
      }),
    )
    assert.ok(text.includes('Dropped · commit'))
    assert.ok(text.includes('The pull request was closed'))
  })
})

describe('a commit no review ran for', () => {
  it('says "No review ran" in the timeline and the facts line, not "Finished"', () => {
    const nodes = view({
      detail: null,
      draft: null,
      outcomes: [{ kind: 'needs_you', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      notifications: [],
      activity: [],
      story: {
        head: HEAD,
        state: null,
        review: null,
        pending:
          'No review ran for this commit: PRowlet stopped before reading it. The reason is above.',
        held: null,
        notRun: true,
        happened: 'h.',
        next: 'n.',
      },
    })
    const text = allText(nodes)
    assert.ok(text.includes('No review ran · commit'))
    assert.ok(factsOf(nodes).includes('· No review ran'), factsOf(nodes))
    assert.equal(text.includes('Finished'), false)
  })
})

describe('a merged or closed pull request, and a status card', () => {
  const quietDoc = (story: Record<string, unknown>, jobState = 'done') => ({
    detail: null,
    draft: null,
    notifications: [],
    activity: [],
    outcomes: [],
    jobs: [
      {
        id: 1,
        state: jobState,
        headSha: HEAD,
        at: '2026-11-25T20:36:00.000Z',
        failure: null,
        attempts: 1,
        dry: false,
      },
    ],
    story: {
      head: HEAD,
      state: null,
      review: null,
      pending: null,
      held: null,
      notRun: false,
      happened: 'h.',
      next: 'n.',
      ended: null,
      endedAt: null,
      canReview: true,
      ...story,
    },
  })

  it('says Merged in the header, with when it was seen, not Finished', () => {
    const text = factsOf(
      view(quietDoc({ ended: 'merged', endedAt: '2026-11-25T20:30:00.000Z', canReview: false })),
    )
    assert.ok(text.startsWith('sam · head b7d4e90 · Merged (seen 30 minutes ago)'), text)
    assert.equal(text.includes('Finished'), false)
  })

  it('says Closed in the header, and Merged instead of Dropped when the newest job was dropped', () => {
    const closed = factsOf(view(quietDoc({ ended: 'closed', endedAt: '2026-11-25T20:30:00.000Z' })))
    assert.ok(closed.includes('· Closed (seen 30 minutes ago)'))
    const dropped = factsOf(
      view(quietDoc({ ended: 'merged', endedAt: '2026-11-25T20:30:00.000Z' }, 'dropped')),
    )
    assert.ok(dropped.includes('· Merged (seen 30 minutes ago)'))
    assert.equal(dropped.includes('head b7d4e90 · Dropped'), false)
  })

  it('does not call a finished job Finished in the header, nor an open pull request merged or closed', () => {
    const facts = factsOf(view(quietDoc({})))
    assert.ok(facts.startsWith('sam · head b7d4e90'), facts)
    assert.doesNotMatch(facts, /Finished|Merged|Closed/)
  })

  it('heads the card with one line of where it stands when nothing waits on the owner, and "Why it needs you" when something does', () => {
    const nodes = view(quietDoc({}))
    const quiet = nodesOf(nodes, (n) => n.tag === 'h2').map(textOf)
    assert.equal(quiet.includes('Why it needs you'), false)
    assert.equal(
      nodesOf(nodes, (n) => String(n.attrs['class']).startsWith('status-line ')).length,
      1,
    )
    const waiting = nodesOf(view(), (n) => n.tag === 'h2').map(textOf)
    assert.equal(waiting.includes('Why it needs you'), true)
  })
})

describe('findings as the write-up counted them', () => {
  const written = (over: Record<string, unknown> = {}) =>
    detail({
      postedKind: 'comment',
      findings: [
        finding({
          id: 'F1',
          title: 'Raised one',
          posted: 'listed',
          postedSeverity: 'major',
          alsoAt: [{ file: 'src/b.ts', line: 40 }],
        }),
        finding({
          id: 'F2',
          title: 'Folded away',
          file: 'src/b.ts',
          line: 40,
          posted: 'folded',
          postedSeverity: 'major',
          foldedInto: 'F1',
        }),
        finding({
          id: 'F5',
          severity: 'major',
          title: 'An unsure one',
          kept: false,
          verdict: 'unsure',
          posted: 'question',
          postedSeverity: 'question',
        }),
        finding({
          id: 'F6',
          title: 'Refuted',
          kept: false,
          verdict: 'refuted',
          posted: 'refuted',
          postedSeverity: 'major',
        }),
      ],
      counts: { major: 1, question: 1 },
      ...over,
    })

  it('shows a folded finding once, under the one that was written up, with where the other points', () => {
    const text = allText(view({ detail: written() }))
    assert.equal(text.split('Raised one').length - 1, 1)
    assert.equal(text.includes('Folded away'), false)
    assert.ok(text.includes('Also found at src/b.ts:40'))
  })

  it('lists an unsure finding as a question, not among the refuted ones', () => {
    const nodes = view({ detail: written() })
    const text = allText(nodes)
    assert.ok(text.includes('1 question'))
    assert.ok(text.includes('checked, not sure'))
    assert.ok(text.includes('1 finding that did not hold up'))
    assert.ok(text.includes('1 major · 1 question'))
  })
})

describe('a finding one of the owner’s notes set aside', () => {
  it('is drawn in its own list, not among the findings that stood', () => {
    const text = allText(
      view({
        detail: detail({
          postedKind: 'comment',
          findings: [
            finding({ id: 'F1', title: 'Stood one', posted: 'listed', postedSeverity: 'major' }),
            finding({
              id: 'F2',
              title: 'Set aside one',
              file: 'src/b.ts',
              posted: 'set-aside',
              postedSeverity: 'blocker',
            }),
          ],
          counts: { major: 1 },
        }),
      }),
    )
    assert.ok(text.includes('Set aside by one of your notes, left out of the review: 1'))
    assert.equal(text.split('Set aside one').length - 1, 1, 'drawn once')
    assert.ok(text.includes('Stood one'))
    assert.equal(text.includes('No finding stood after the verifier.'), false)
  })

  it('says on the card that a finding was answered before and got no new comment', () => {
    const words = 'Answered before on the pull request, so it got no new comment.'
    assert.ok(textOf(pull.findingCard(finding({ answered: true }))).includes(words))
    assert.ok(!textOf(pull.findingCard(finding())).includes(words))
  })

  it('links the note id on a set-aside card to that repository on the Memory screen, as the only link', () => {
    const aside = finding({ id: 'F2', posted: 'set-aside', setAsideByNote: 'm-3f9a1c20' })
    const card = pull.findingCard(aside, null, 'acme/api')
    const links = nodesOf([card], (n) => n.tag === 'a')
    assert.deepEqual(
      links.map((a) => [a.attrs['href'], textOf(a)]),
      [['#/memory/acme/api', 'm-3f9a1c20']],
    )
    assert.ok(textOf(card).includes('Set aside by your note m-3f9a1c20.'))
    // the full page passes its own repository, so the link is there too
    const page = view({ detail: detail({ findings: [aside], counts: {} }) })
    assert.deepEqual(
      nodesOf(page, (n) => n.tag === 'a' && String(n.attrs['href']).startsWith('#/memory')).map(
        (a) => a.attrs['href'],
      ),
      ['#/memory/acme/api'],
    )
    // without a repository the id stays plain text
    assert.equal(nodesOf([pull.findingCard(aside)], (n) => n.tag === 'a').length, 0)
  })

  it('names the note by its id on the card, and when only that finding held says so instead of "No findings"', () => {
    const text = allText(
      view({
        detail: detail({
          postedKind: 'nothing',
          findings: [
            finding({
              id: 'F2',
              title: 'Set aside one',
              file: 'src/b.ts',
              posted: 'set-aside',
              postedSeverity: 'blocker',
              setAsideByNote: 'm-3f9a1c20',
            }),
          ],
          counts: {},
        }),
      }),
    )
    assert.ok(text.includes('Set aside by your note m-3f9a1c20.'))
    assert.ok(text.includes('One of your notes set a finding aside, so none is left.'))
    assert.equal(text.includes('No finding stood after the verifier.'), false)
  })
})

// A review that ran and left the pull request to its owner: the card in the order the owner needs it.
describe('the card of a review that left the pull request to its owner', () => {
  const STOP = {
    stopped: [
      [
        'An invisible character (U+FEFF, byte order mark) is in ',
        { code: 'tests/a.test.ts' },
        ', line 38.',
      ],
      ['The scan found 2 more places.'],
    ],
    author: 'This review was not posted, so the author has not seen it. It found 1 major, 1 minor.',
    approval: 'The 1 major would have stopped an approval too.',
    todo: [
      'Ask the author to write it as an escape (',
      { code: 'uFEFF' },
      '), or review it yourself on GitHub.',
    ],
    again: null,
    copy: true,
  }
  const NOTE = {
    id: 9,
    kind: 'needs_you',
    repo: 'acme/api',
    number: 412,
    title: 'Add retry to the uploader',
    commit: HEAD,
    counts: null,
    why: 'The pull request text has hidden characters or phrases aimed at an AI reviewer, so it needs your own review.',
    at: '2026-11-25T20:36:00.000Z',
    ageMs: 24 * 60_000,
    waiting: true,
  }
  const stopDoc = (story: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    view({
      notifications: [NOTE],
      outcomes: [{ kind: 'needs_you', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      draft: null,
      detail: detail({ postedKind: 'nothing', forAuthor: '**Major: x** (`a.ts:1`)' }),
      story: { head: HEAD, stop: STOP, ...story },
      ...extra,
    })
  const whyOf = (nodes: Node[]): Node => {
    const why = nodesOf(nodes, (n) => String(n.attrs['class']).startsWith('why'))[0]
    assert.ok(why)
    return why
  }

  const rowsOf = (nodes: Node[]): [string, string][] =>
    nodesOf(nodes, (n) => n.attrs['class'] === 'stop-row').map((row) => [
      textOf(row.children[0] as Node),
      textOf(row.children[1] as Node),
    ])

  it('draws four labelled rows in order, then where it is', () => {
    const why = whyOf(stopDoc({}))
    assert.deepEqual(rowsOf([why]), [
      [
        'Stopped by',
        'An invisible character (U+FEFF, byte order mark) is in tests/a.test.ts, line 38.The scan found 2 more places.',
      ],
      ['The author', STOP.author],
      ['Approval', STOP.approval],
      [
        'What to do',
        'Ask the author to write it as an escape (uFEFF), or review it yourself on GitHub.',
      ],
    ])
    assert.equal(nodesOf([why], (n) => n.tag === 'dl').length, 1)
    assert.equal(nodesOf([why], (n) => n.tag === 'dt').length, 4)
    const last = nodesOf([why], (n) => String(n.attrs['class']).startsWith('why-line')).map(textOf)
    assert.ok((last[0] ?? '').includes('On commit b7d4e90'))
    assert.ok(!textOf(why).includes('Open it on GitHub and review it yourself'))
  })

  it('leaves out a row with nothing true to say', () => {
    const labels = (stop: Record<string, unknown>) =>
      rowsOf([whyOf(stopDoc({ stop: { ...STOP, ...stop } }))]).map(([label]) => label)
    assert.deepEqual(labels({ author: null }), ['Stopped by', 'Approval', 'What to do'])
    assert.deepEqual(labels({ approval: null }), ['Stopped by', 'The author', 'What to do'])
    assert.deepEqual(labels({ author: null, approval: null }), ['Stopped by', 'What to do'])
  })

  it('gives the author row the counts the header strip gives, a refuted finding in neither and nits in both', async () => {
    const mk = (id: string, severity: string, over: Record<string, unknown> = {}) => ({
      id,
      severity,
      category: 'correctness',
      file: 'a.ts',
      line: 1,
      endLine: null,
      text: `${id} title\nbody`,
      kept: true,
      lens: 'correctness',
      verdict: 'confirmed',
      ...over,
    })
    const rec = {
      jobId: 1,
      repo: 'acme/api',
      number: 1,
      headSha: HEAD,
      baseSha: 'c'.repeat(40),
      gate: 'REVISE',
      reasons: [],
      findingsText: '',
      findings: [
        mk('a', 'major'),
        mk('b', 'minor'),
        mk('c', 'minor'),
        mk('n', 'nit'),
        mk('r', 'blocker', { kept: false, verdict: 'refuted' }),
      ],
      draftText: null,
      coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
      lenses: [],
      postedKind: 'draft',
      reviewId: 9,
      model: null,
      costUsd: null,
      costPartial: false,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      createdAt: 1,
    }
    const { pullDetail } = await import('../../src/core/pullDetail.js')
    const { authorSentence } = await import('../../src/core/stopCard.js')
    const d = pullDetail({ record: rec as never, usage: [] })
    assert.ok(d)
    const strip = pull.summaryLine(d)
    const inside = /It found (.*)\.$/.exec(authorSentence('draft', d.counts, 0) ?? '')?.[1]
    assert.equal(inside, '1 major, 2 minors, 1 nit')
    assert.ok(strip.startsWith(inside?.replaceAll(', ', ' \u00b7 ') ?? 'x'), strip)
    assert.ok(!strip.includes('blocker'), strip)
  })

  it('draws the path as text in a code element, whatever it holds', () => {
    const hostile = '<img src=x onerror=alert(1)>'
    const nodes = stopDoc({
      stop: { ...STOP, stopped: [['A hidden character in ', { code: hostile }, '.']] },
    })
    const code = nodesOf(nodes, (n) => n.tag === 'code' && n.attrs['class'] === 'stop-code')
    assert.deepEqual(code.map(textOf), [hostile, 'uFEFF'])
    assert.equal(nodesOf(nodes, (n) => n.tag === 'img').length, 0)
  })

  it('keeps the notice’s own sentence and the usual step when the record kept no places', () => {
    const text = textOf(whyOf(stopDoc({ stop: { ...STOP, stopped: [], todo: null } })))
    assert.ok(text.includes('hidden characters or phrases aimed at an AI reviewer'))
    assert.ok(text.includes('Open it on GitHub and review it yourself.'))
    assert.ok(text.includes(STOP.author))
  })

  it('shows today’s card, with no new lines, when the story has none', () => {
    const nodes = stopDoc({ stop: null })
    assert.equal(nodesOf(nodes, (n) => n.attrs['class'] === 'why-line').length, 0)
    assert.ok(textOf(whyOf(nodes)).includes('hidden characters or phrases'))
  })

  it('says a new review of the same commit stops the same way unless PRowlet changed, when the story says so', () => {
    const again =
      'The new review reads the same commit, so expect the same stop, unless PRowlet was updated since.'
    assert.ok(textOf(whyOf(stopDoc({ stop: { ...STOP, again } }))).includes(again))
    assert.ok(!textOf(whyOf(stopDoc({}))).includes('same stop'))
  })

  it('offers "Copy findings for the author" only when there are findings to copy and nothing was posted', () => {
    const button = (nodes: Node[]) => nodesOf(nodes, (n) => n.attrs['data-copy'] === 'findings')
    const [one] = button(stopDoc({}))
    assert.equal(textOf(one as Node), 'Copy findings for the author')
    assert.equal(one?.tag, 'button')
    assert.equal(button(stopDoc({ stop: { ...STOP, copy: false } })).length, 0)
    assert.equal(button(stopDoc({}, { detail: detail({ forAuthor: null }) })).length, 0)
    assert.equal(button(stopDoc({ stop: null })).length, 0)
  })

  it('shows the path once: a heading above the cards leaves the card with the line only', () => {
    const nodes = view({
      detail: detail({
        findings: [
          finding({ id: 'a', file: 'src/a.ts', line: 3 }),
          finding({ id: 'b', file: 'src/b.ts', line: 9, endLine: 12 }),
          finding({ id: 'c', file: 'src/b.ts', line: null }),
        ],
        counts: { major: 3 },
      }),
    })
    const heads = nodesOf(nodes, (n) => n.attrs['class'] === 'file-head').map(textOf)
    assert.deepEqual(heads, ['src/a.ts', 'src/b.ts'])
    const where = nodesOf(nodes, (n) => n.attrs['class'] === 'where').map(textOf)
    assert.deepEqual(where, ['line 3', 'lines 9-12'])
  })

  it('still gives the whole place on a card when no heading stands above it', () => {
    const nodes = view({
      detail: detail({
        findings: [finding({ id: 'a', file: 'src/a.ts', line: 3 })],
        counts: { major: 1 },
      }),
    })
    assert.equal(nodesOf(nodes, (n) => n.attrs['class'] === 'file-head').length, 0)
    assert.deepEqual(nodesOf(nodes, (n) => n.attrs['class'] === 'where').map(textOf), [
      'src/a.ts:3',
    ])
  })
})

describe('a question that counts as a minor', () => {
  const holdOf = (countsAsMinor: boolean) => ({
    f: { id: 'F1', ref: 'r', dismissed: null, raised: null, countsAsMinor },
    doc: { repo: 'acme/api', number: 7 },
    head: 'a1c2e3f',
    now: 0,
  })

  it('says it counts toward the limit, and that strict holds on any minor, only on such a question', () => {
    const counted = textOf(pull.findingCard(finding({ verdict: 'unsure' }), holdOf(true)))
    assert.ok(counted.includes('A question rated minor'), counted)
    assert.ok(counted.includes('under strict any minor holds it'), counted)
    const holding = textOf(pull.findingCard(finding(), holdOf(false)))
    assert.ok(!holding.includes('A question rated minor'), holding)
  })
})

describe('a request for changes on the page', () => {
  const stands = {
    stands: true,
    label: 'Request stands',
    detail: "PRowlet's request for changes on commit a1c2e3f is still on the pull request.",
    head: HEAD,
    at: '2026-11-25T20:40:00.000Z',
  }
  const takenBack = {
    stands: false,
    label: 'Request taken back',
    detail:
      "PRowlet's request for changes on commit a1c2e3f is taken back: the problems it rested on are no longer in the pull request.",
    head: HEAD,
    at: '2026-11-25T20:50:00.000Z',
  }

  it('says whether the request stands or was taken back, and why, under the review', () => {
    assert.match(allText(view({ request: stands })), /Request stands.*is still on the pull request/)
    const back = allText(view({ request: takenBack }))
    assert.match(back, /Request taken back/)
    assert.match(back, /no longer in the pull request/)
    assert.ok(!allText(view({ request: null })).includes('Request stands'))
    assert.ok(!allText(view({})).includes('Request taken back'))
  })

  it('calls the outcome and the notice a request, and a Comment a Comment', () => {
    const asRequest = view({
      outcomes: [{ kind: 'posted', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      notifications: [
        {
          id: 9,
          kind: 'posted',
          repo: 'acme/api',
          number: 412,
          title: 'Add retry to the uploader',
          commit: HEAD,
          counts: { blocker: 1 },
          why: 'Requested changes: 1 blocker.',
          at: '2026-11-25T20:36:00.000Z',
          ageMs: 24 * 60_000,
          waiting: false,
        },
      ],
    })
    const text = allText(asRequest)
    assert.ok(text.includes('Changes asked on GitHub'), text)
    assert.ok(!text.includes('Posted a comment review'), text)
    const asComment = view({
      outcomes: [{ kind: 'posted', headSha: HEAD, at: '2026-11-25T20:36:00.000Z' }],
      notifications: [
        {
          id: 9,
          kind: 'posted',
          repo: 'acme/api',
          number: 412,
          title: 'x',
          commit: HEAD,
          counts: null,
          why: 'Not approved because: a check is failing.',
          at: '2026-11-25T20:36:00.000Z',
          ageMs: 24 * 60_000,
          waiting: false,
        },
      ],
    })
    assert.ok(allText(asComment).includes('Posted a comment review'))
  })

  it('marks the finding the standing request rests on, and only that one', () => {
    const hold = (id: string, restsRequest: boolean) => ({
      f: {
        id,
        ref: 'r1',
        dismissed: null,
        restsRequest,
      },
      doc: { repo: 'acme/api', number: 412 },
      head: HEAD,
      now: NOW,
    })
    const note = 'request for changes on this pull request rests on this finding'
    assert.ok(textOf(pull.findingCard(finding(), hold('F1', true))).includes(note))
    assert.ok(!textOf(pull.findingCard(finding(), hold('F2', false))).includes(note))
    assert.ok(!textOf(pull.findingCard(finding())).includes(note))
  })
})

describe('a finding outside the changed files', () => {
  it('is labelled on its card, with no line, and where another finding names it', () => {
    const card = pull.findingCard(
      finding({ file: 'docs/guide.md', line: null, outside: { exists: true } }),
    )
    // no words stand where a path would; a sentence under the finding says it
    assert.equal(nodesOf([card], (n) => n.attrs['class'] === 'where').length, 0)
    assert.match(textOf(card), /The file it names is not among the changed files: docs\/guide\.md/)
    const other = pull.findingCard(
      finding({ alsoAt: [{ file: 'docs/guide.md', line: null, outside: { exists: false } }] }),
    )
    assert.match(textOf(other), /Also found at docs\/guide\.md \(not in this commit\)/)
  })

  it('shows a hostile path as text only', () => {
    const file = 'docs/<img src=x onerror=alert(1)>.md'
    const card = pull.findingCard(finding({ file, line: null, outside: { exists: true } }))
    assert.match(textOf(card), /The file it names is not among the changed files: docs\/<img/)
    assert.equal(nodesOf([card], (n) => n.tag === 'img' || n.tag === 'a').length, 0)
  })
})

describe('what a finding outside the changed files says of its file', () => {
  const card = (outside: unknown): string =>
    textOf(pull.findingCard(finding({ file: 'docs', line: null, outside })))

  it('names a folder or a missing file, and says how the finding goes away', () => {
    assert.match(card({ exists: false }), /The file it names is not in this commit: docs/)
    assert.match(card({ exists: false, folder: true }), /It names a folder, not a file: docs/)
    assert.match(card({ exists: true }), /It clears when the file is changed/)
    assert.doesNotMatch(textOf(pull.findingCard(finding())), /It clears when/)
  })
})

describe('a large review on the page', () => {
  const read = (reused?: number): string => {
    const big = {
      groups: 3,
      planned: 'planned as a change in several parts',
      lines: [],
      notReached: [],
      notReachedCount: 0,
      skimmed: [],
      skimmedCount: 0,
      ...(reused === undefined ? {} : { reused }),
    }
    return allText(view({ detail: detail({ big }) }))
  }

  it('says how many passes were taken from an earlier review', () => {
    assert.ok(read(9).includes(' 9 passes were taken from an earlier review of it.'))
    assert.ok(read(1).includes(' 1 pass was taken from an earlier review of it.'))
    assert.ok(!read().includes('earlier review'))
  })
})

describe('the figures beside a review', () => {
  const figures = (job: Record<string, unknown>): string => {
    const nodes = view({ jobs: [{ id: 1, headSha: HEAD, at: '2026-11-25T20:36:00.000Z', ...job }] })
    return textOf(nodesOf(nodes, (n) => n.attrs['aria-label'] === 'This review')[0] as Node)
  }

  it('says how long the job waited and took by the clock, and what it cost', () => {
    const said = figures({
      state: 'done',
      waitedMs: 720_000,
      tookMs: 540_000,
      costUsd: 3.88,
      costPartial: true,
    })
    assert.ok(said.includes('Waited12 mrequest to start'), said)
    assert.ok(said.includes('Took9 mstart to end'), said)
    assert.ok(said.includes('$3.88+'), said)
  })

  it('says a figure of a job still under way is so far, and leaves out one that was not recorded', () => {
    const said = figures({ state: 'reviewing', waitedMs: null, tookMs: 360_000 })
    assert.ok(said.includes('Took6 mso far'), said)
    assert.equal(said.includes('Waited'), false)
  })

  it('draws what would fix a finding after its explanation, when the record kept it', () => {
    const finding = (detail().findings as Record<string, unknown>[])[0]
    const card = (fix: unknown): string =>
      textOf(
        nodesOf(
          view({ detail: detail({ findings: [{ ...finding, fix }] }) }),
          (n) => n.tag === 'article',
        )[0] as Node,
      )
    assert.ok(
      card('Stop after three tries.').includes('What would fix it: Stop after three tries.'),
    )
    assert.equal(card(undefined).includes('What would fix it'), false)
  })
})

describe('the page in each situation', () => {
  /** When the newest job ended, after the review before it. */
  const LATER = '2026-11-25T20:44:00.000Z'
  const job = {
    id: 1,
    headSha: HEAD,
    at: '2026-11-25T20:30:00.000Z',
    failure: null,
    attempts: 1,
    dry: false,
  }
  const story = { head: HEAD, state: null, review: null, happened: 'h.', next: 'n.' }
  const course = {
    arrivedAt: '2026-11-25T20:00:00.000Z',
    startedAt: '2026-11-25T20:30:00.000Z',
    endedAt: '2026-11-25T20:40:00.000Z',
  }
  const page = (over: Record<string, unknown>, more: Record<string, unknown> = {}): Node[] =>
    view({
      notifications: [],
      outcomes: [],
      activity: [],
      draft: null,
      detail: null,
      jobs: [{ ...job, state: 'done' }],
      story: { ...story, ...more },
      course,
      ...over,
    })
  const classed = (nodes: Node[], name: string): Node[] =>
    nodesOf(nodes, (n) =>
      String(n.attrs['class'] ?? '')
        .split(' ')
        .includes(name),
    )
  const first = (nodes: Node[], name: string): string => textOf(classed(nodes, name)[0] as Node)
  const reviewed = (postedKind: string, counts: Record<string, number>) => ({
    review: {
      line: postedKind === 'approval' ? 'Approved' : 'Posted.',
      commit: HEAD,
      moved: false,
    },
    of: detail({ postedKind, gate: 'PASS', findings: [], counts }),
  })
  const done = (postedKind: string, counts: Record<string, number> = {}): Node[] => {
    const { review, of } = reviewed(postedKind, counts)
    return page({ detail: of }, { review })
  }

  it('approved: chip, way back, green line, the pleased owl and the course', () => {
    const nodes = done('approval')
    assert.equal(first(nodes, 'lbl'), 'Approved')
    assert.equal(first(nodes, 'page-back'), 'Approved')
    assert.ok(
      first(nodes, 'tone-green').startsWith('Approved on GitHub. After the last check, nothing'),
    )
    assert.ok(first(nodes, 'tone-green').endsWith('Nothing is waiting on you here.'))
    assert.ok(classed(nodes, 's-approved').length > 0)
    assert.equal(classed(nodes, 'course-step').length, 3)
    assert.ok(first(nodes, 'gate').includes('Approved'))
  })

  it('commented, changes asked and no findings say so, and only an approval gets its owl', () => {
    assert.equal(first(done('comment', { minor: 1 }), 'lbl'), 'Commented')
    const asked = done('changes_requested', { blocker: 1 })
    assert.equal(first(asked, 'lbl'), 'Changes asked')
    assert.equal(classed(asked, 'tone-violet').length, 1)
    const none = done('comment')
    assert.equal(first(none, 'lbl'), 'Commented', 'a posted Comment is in the Commented list')
    assert.ok(first(none, 'no-finding').includes('No findings'))
    assert.equal(classed(none, 's-approved').length, 0)
  })

  it('under review: the reading owl, never "not reviewed", and the two side cards', () => {
    const inbox = {
      health: { places: 1 },
      home: { reviewing: [], next: [], nextMore: 0 },
    }
    const doc = {
      repo: 'acme/api',
      number: 7,
      author: 'riley',
      title: 'Sign the releases',
      jobs: [{ ...job, state: 'reviewing' }],
      outcomes: [],
      notifications: [],
      activity: [],
      course: { ...course, endedAt: null },
      recentTookMs: [180_000, 840_000, 300_000],
      story: { ...story, pending: 'No review has been kept for this commit yet.' },
    }
    const nodes = pull.pullView(doc, NOW, 'detail', undefined, inbox) as Node[]
    const said = allText(nodes)
    assert.equal(first(nodes, 'lbl'), 'Reviewing')
    assert.equal(first(nodes, 'page-back'), 'Home')
    assert.ok(said.includes('Reading it now'))
    assert.ok(said.includes('under review for'))
    assert.ok(!said.includes('has not reviewed'))
    assert.ok(said.includes('Nothing else is in line.'))
    assert.ok(said.includes('The last 3 took'))
    assert.ok(said.includes('3 to 14 m'))
    const two = pull.pullView({ ...doc, recentTookMs: [1, 2] }, NOW, 'detail', undefined, inbox)
    assert.ok(!allText(two as Node[]).includes('took'))
  })

  it('cut off or last read a while ago: says so, with an owl at rest and no share of the time', () => {
    const doc = {
      repo: 'acme/api',
      number: 7,
      author: 'riley',
      title: 'Sign the releases',
      jobs: [{ ...job, state: 'reviewing' }],
      outcomes: [],
      notifications: [],
      activity: [],
      course: { ...course, endedAt: null },
      story: { ...story, pending: 'No review has been kept for this commit yet.' },
    }
    const shown = (): { said: string; reading: number } => {
      const nodes = pull.pullView(doc, NOW, 'detail', undefined, null) as Node[]
      return { said: allText(nodes), reading: classed(nodes, 's-reviewing').length }
    }
    assert.equal(shown().reading, 1)
    try {
      render.setServiceRunning(false)
      const stopped = shown()
      assert.equal(stopped.reading, 0)
      assert.match(stopped.said, /Interrupted/)
      assert.match(stopped.said, /prowlet status/)
      assert.doesNotMatch(stopped.said, /Reading it now|is reading it now|has not reviewed/)
    } finally {
      render.setServiceRunning(true)
    }
    try {
      render.setConnectionLost(true)
      const lost = shown()
      assert.equal(lost.reading, 0)
      assert.doesNotMatch(lost.said, /Reading it now|is reading it now|has not reviewed/)
    } finally {
      render.setConnectionLost(false)
    }
  })

  it('a newer commit under review: its own wait and time so far, and how the review below was read', () => {
    const nodes = page(
      {
        jobs: [
          { ...job, state: 'reviewing', waitedMs: 120_000, tookMs: 540_000 },
          { ...job, id: 2, state: 'done', waitedMs: 60_000, tookMs: 240_000 },
        ],
        detail: detail({ jobId: 2, postedKind: 'comment', outputTokens: 640 }),
        course: { ...course, endedAt: null },
      },
      {
        state: { label: 'Reviewing now', next: 'The result appears here.', review: false },
        review: {
          line: 'Posted a Comment with 1 finding',
          commit: 'a1c2e3f4'.repeat(5),
          moved: true,
        },
      },
    )
    const said = allText(nodes)
    assert.match(said, /Waited2 mrequest to startTook9 mso far/)
    assert.doesNotMatch(said, /Took4 m/)
    assert.doesNotMatch(said, /Output640/)
    assert.match(said, /How it was read/)
    assert.match(said, /this review is of the earlier one/)
  })

  it('failed: the reason and what helps in a pink line, and Review again first', () => {
    const nodes = page(
      { jobs: [{ ...job, state: 'failed' }] },
      { pending: 'Why it failed: it ran out of time.', next: 'Ask for a review.' },
    )
    assert.equal(first(nodes, 'lbl'), 'Failed')
    assert.equal(first(nodes, 'tone-pink'), 'Why it failed: it ran out of time. Ask for a review.')
    assert.equal(classed(nodes, 'newer').length, 1)
  })

  const kept = (line: string, over: Record<string, unknown> = {}) => ({
    review: { line, commit: HEAD, moved: false },
    ...over,
  })

  it('an approval that was taken back never looks like one', () => {
    const nodes = page(
      {
        detail: detail({ gate: 'REVISE', counts: { minor: 1 }, postedKind: 'approval' }),
        outcomes: [{ kind: 'approved', headSha: HEAD, at: course.endedAt, withdrawn: true }],
      },
      kept('Approved', {
        takenBack: 'The head moved after PRowlet approved: its approval was dismissed.',
      }),
    )
    assert.equal(first(nodes, 'lbl'), 'Approval withdrawn')
    assert.equal(first(nodes, 'page-back'), 'Approved')
    assert.match(
      first(nodes, 'tone-pink'),
      /^The approval was taken back\. The head moved after PRowlet approved: its approval was dismissed\./,
    )
    assert.equal(classed(nodes, 'tone-green').length, 0)
    assert.equal(classed(nodes, 's-approved').length, 0, 'the pleased owl')
    assert.match(allText(nodes), /Approved.*Taken back/)
    assert.doesNotMatch(first(nodes, 'status-line'), /Approved on GitHub/)
    // nothing speaks for an approval that is gone: not the card, the line under the title or "How it was read"
    assert.doesNotMatch(allText(nodes), /can follow later/i)
  })

  it('a failed review over an earlier one: why it failed, and which commit the findings below are of', () => {
    const nodes = page(
      {
        jobs: [
          { ...job, state: 'failed', at: LATER },
          { ...job, id: 2, state: 'done' },
        ],
        detail: detail({ postedKind: 'comment' }),
      },
      kept('Posted a Comment with 1 finding', {
        trouble: 'Why it failed: it ran out of time. It was tried 2 times.',
      }),
    )
    const said = first(nodes, 'tone-pink')
    assert.match(said, /^Why it failed: it ran out of time\. It was tried 2 times\./)
    assert.match(
      said,
      /The review below is of commit [0-9a-f]{7}: Posted a Comment with 1 finding\./,
    )
    // the time beside the chip is the failure's, not the arrival's
    const [when] = nodesOf(classed(nodes, 'pull-top'), (n) => n.tag === 'time')
    assert.equal(when?.attrs['datetime'], LATER)
  })

  it('a dropped review over an earlier one says so, with its reason', () => {
    const nodes = page(
      {
        jobs: [
          { ...job, state: 'dropped', failure: 'x', at: LATER },
          { ...job, id: 2, state: 'done' },
        ],
        detail: detail({ postedKind: 'approval' }),
      },
      kept('Approved', { trouble: 'Why it was dropped: the head moved.' }),
    )
    assert.equal(first(nodes, 'lbl'), 'Dropped')
    assert.match(
      allText(nodes),
      /Approved on GitHub\..*A newer review did not finish\. Why it was dropped: the head moved\./,
    )
  })

  it('in line after an earlier review: its place is said', () => {
    const nodes = page(
      { jobs: [{ ...job, state: 'queued' }], detail: detail({ postedKind: 'comment' }) },
      kept('Posted a Comment with 1 finding', {
        state: {
          label: 'Queued for review · place 3',
          next: 'PRowlet starts it on its turn.',
          review: false,
        },
      }),
    )
    assert.match(allText(nodes), /Queued for review · place 3\. PRowlet starts it on its turn\./)
  })

  it('in line: says once that it was not reviewed yet', () => {
    const nodes = page(
      { jobs: [{ ...job, state: 'queued' }], review: { state: 'queued', position: 1 } },
      {
        pending: 'No review has been kept for this commit yet.',
        happened: 'PRowlet has not reviewed it yet.',
      },
    )
    const said = allText(nodes)
    assert.match(said, /PRowlet has not reviewed it yet\./)
    assert.doesNotMatch(said, /No review has been kept/)
  })

  it('in line and the own pull request have their chips', () => {
    assert.equal(first(page({ jobs: [{ ...job, state: 'queued' }] }), 'lbl'), 'In line')
    assert.equal(first(page({ own: {} }), 'lbl'), 'Your own')
  })
})
