// The findings copied for the author: only what the author would be told, written as the posted review writes it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AUTHOR_TEXT_CHARS } from '../../src/core/authorText.js'
import { holdingFindingsOf } from '../../src/core/findingDismissals.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { finding as pfinding } from '../findingFixtures.js'
import type { PanelRunSpec } from '../panelFixtures.js'
import { JOB, blocker, build, outcomeOf } from '../publishStepRig.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { KeptFinding, NewReviewRecord } from '../../src/core/watch-ports.js'

const HEAD = 'a'.repeat(40)

const finding = (id: string, over: Partial<KeptFinding> = {}): KeptFinding => ({
  id,
  severity: 'major',
  category: 'correctness',
  file: 'src/uploader.ts',
  line: 57,
  endLine: null,
  text: `Title ${id}\nBody of ${id}.`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

const record = (findings: KeptFinding[], over: Partial<NewReviewRecord> = {}): NewReviewRecord => ({
  jobId: 7,
  repo: 'acme/api',
  number: 1,
  headSha: HEAD,
  baseSha: 'c'.repeat(40),
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings,
  draftText: null,
  coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'nothing',
  reviewId: null,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: 1,
  ...over,
})

const textOf = (findings: KeptFinding[], over: Partial<NewReviewRecord> = {}): string | null =>
  pullDetail({ record: record(findings, over), usage: [] })?.forAuthor ?? null

describe('the findings copied for the author', () => {
  it('writes severity, place, title and explanation, worst first', () => {
    const text = textOf([
      finding('m', { severity: 'minor', file: 'b.ts', line: 3 }),
      finding('j', { severity: 'major', endLine: 60 }),
    ])
    assert.equal(
      text,
      [
        'Findings from a review of commit aaaaaaa, 2 in all:',
        '💬 **Title j** (`src/uploader.ts:57-60`)\n\nBody of j.',
        '💬 **Title m** (`b.ts:3`)\n\nBody of m.',
      ].join('\n\n'),
    )
  })

  it('leaves nits, refuted and dismissed findings out', () => {
    const text = textOf([
      finding('n', { severity: 'nit' }),
      finding('r', { kept: false, verdict: 'refuted' }),
      finding('d', { dismissed: true }),
      finding('k'),
    ])
    assert.ok(text?.includes('Title k'))
    for (const id of ['n', 'r', 'd']) assert.ok(!text?.includes(`Title ${id}`), id)
  })

  it('writes an unsure finding as a question', () => {
    const text = textOf([finding('q', { kept: false, verdict: 'unsure' })])
    assert.ok(text?.includes('\n\n💬 **Title q** (`src/uploader.ts:57`)'), text ?? '')
    assert.ok(text?.includes('Could you confirm whether it is a problem?'))
  })

  it('starts with one line that says what it is, the commit and how many findings: no product name, no mention', () => {
    const text = textOf([finding('a'), finding('b'), finding('n', { severity: 'nit' })]) ?? ''
    assert.equal(text.split('\n')[0], 'Findings from a review of commit aaaaaaa, 2 in all:')
    assert.equal(text.split('\n')[1], '')
    assert.ok(!/prowlet|@/i.test(text.split('\n')[0] ?? ''))
  })

  describe('a diagram', () => {
    const DIAGRAM = 'request -> queue -> worker\n  |             |\n  +---- retry <-+'
    const FENCE = '`'.repeat(3)
    const withDiagram = (diagram: string): string =>
      textOf([finding('g', { text: `Title g\nThe retry loops.\n${diagram}`, diagram })]) ?? ''

    it('arrives apart from the explanation, as a fenced block with its lines as they were', () => {
      const text = withDiagram(DIAGRAM)
      assert.ok(text.includes(`The retry loops.\n\n${FENCE}text\n${DIAGRAM}\n${FENCE}`), text)
      assert.ok(!text.includes('-&gt;'), text)
    })

    it('is replaced by a sentence when the diagram rule refuses it, and the explanation stays', () => {
      for (const bad of ['a <!-- b', 'caf\u00e9 -> x', 'x'.repeat(101)]) {
        const text = withDiagram(bad)
        assert.ok(text.includes('The retry loops.\n\n(A diagram is left out here.)'), text)
        assert.ok(!text.includes(bad), text)
        assert.ok(!text.includes(FENCE), text)
      }
    })
  })

  it('names a file with no line by its path alone', () => {
    assert.ok(textOf([finding('w', { line: null })])?.includes('(`src/uploader.ts`)'))
  })

  it('cleans it as a posted review is: no tag or backtick in a place, no HTML comment opening', () => {
    const text = textOf([finding('x', { file: 'a`b<c>.ts', text: 'T <!-- hide\nBody <!-- more' })])
    assert.ok(text?.includes("(`a'b&lt;c>.ts:57`)"), text ?? '')
    assert.ok(!text?.includes('<!--'), text ?? '')
  })

  it('is there only when nothing was posted to the author, and only when something is left to tell', () => {
    assert.ok(textOf([finding('k')], { postedKind: 'draft' }) !== null)
    assert.equal(textOf([finding('k')], { postedKind: 'comment' }), null)
    assert.equal(textOf([finding('k')], { postedKind: 'approval' }), null)
    assert.equal(textOf([finding('n', { severity: 'nit' })]), null)
    assert.equal(textOf([]), null)
  })

  it('stops at its size and says how many findings it left out', () => {
    const big = 'x'.repeat(3500)
    const many = Array.from({ length: 30 }, (_, i) => finding(`f${i}`, { text: `T${i}\n${big}` }))
    const text = textOf(many) ?? ''
    assert.ok(text.length <= AUTHOR_TEXT_CHARS + 200, String(text.length))
    assert.match(text, /\n\n\d+ more findings are not copied here\.$/)
  })

  describe('whatever the store holds, the copy is safe to paste', () => {
    const hostile = (body: string, title = 'Plain title'): string =>
      textOf([finding('h', { text: `${title}\n${body}` })]) ?? ''
    const ZW = String.fromCharCode(0x200b)
    const RLO = String.fromCharCode(0x202e)
    const FENCE = '`'.repeat(3)

    it('has no live mention', () => {
      const text = hostile('Ask @octocat or @acme/team to look.', 'Hi @octocat')
      assert.ok(!/(?<!`)@(octocat|acme)/.test(text), text)
    })

    it('has no link that hides its target and no bare link', () => {
      const text = hostile(
        'See [the docs](http://evil.example/x) and https://evil.example/y or www.evil.example.',
      )
      assert.ok(!text.includes('](http'), text)
      assert.ok(!/https?:\/\//.test(text), text)
      assert.ok(!/evil\.example/.test(text), text)
    })

    it('has no open code fence', () => {
      const text = hostile(`Try this:\n${FENCE}js\nrun()\n`)
      assert.ok(!text.includes(FENCE), text)
    })

    it('has no hidden character, in the title, the explanation or the file name', () => {
      const text =
        textOf([finding('h', { file: `src/a${RLO}b.ts`, text: `Ti${ZW}tle\nBo${RLO}dy` })]) ?? ''
      assert.ok(!/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(text), text)
      assert.ok(text.includes('Title'), text)
    })

    it('has no bot command at the start of a line, and no severity the list does not hold', () => {
      const text = textOf([
        finding('h', { text: 'Title\n/approve now', severity: 'fatal<script>' }),
      ])
      assert.ok(!/^\/approve/m.test(text ?? ''), text ?? '')
      assert.ok(!(text ?? '').includes('<script>'), text ?? '')
    })

    it('leaves a text that cannot be made safe out, and says so', () => {
      const text = hostile('Key AKIAIOSFODNN7EXAMPLE and a path /Users/someone/secret.txt')
      assert.ok(!text.includes('AKIAIOSFODNN7EXAMPLE'), text)
      assert.ok(!text.includes('/Users/someone'), text)
    })
  })
})

describe('how a copied finding stands', () => {
  const holding = [
    { id: 'j', key: 'j', storedIds: ['j'], fixFirst: true },
    { id: 'q', key: 'q', storedIds: ['q'], fixFirst: true },
  ]
  const said = (merged: boolean): string =>
    pullDetail({
      record: record([finding('j'), finding('q', { kept: false, verdict: 'unsure' })]),
      usage: [],
      holding,
      ...(merged ? { merged: true } : {}),
    })?.forAuthor ?? ''

  it('is a fix before merging, or first once merged; a question is never called one', () => {
    for (const [merged, words] of [
      [false, 'This needs a fix before merging.'],
      [true, 'Fix first.'],
    ] as const) {
      const [, fix = '', question = ''] = said(merged).split(/\n\n(?=\S+ \*\*Title)/)
      assert.ok(fix.includes(words), said(merged))
      assert.doesNotMatch(question, /needs a fix|Fix first|can wait/)
      assert.match(question, /Could you confirm/)
    }
  })
})

describe('the copy and a posted comment', () => {
  const kinds: [string, PanelRunSpec][] = [
    ['a blocker', { kept: [blocker()] }],
    ['a major with what would fix it', { kept: [pfinding('f', { fix: 'Check the list first.' })] }],
    [
      'a minor that can wait',
      { kept: [blocker(), pfinding('m', { severity: 'minor', line: 12 })] },
    ],
    ['a diagram', { kept: [pfinding('d', { diagram: 'a -> b\n  |\n  c' })] }],
  ]

  it('keeps the branch a review read as it is, or not at all', () => {
    const baseOf = (baseRef: string) =>
      buildReviewRecord({
        job: { ...JOB, baseRef },
        panel: outcomeOf().panel,
        passUsage: [],
        step: {},
        now: 1,
      }).coverage.baseRef
    assert.equal(baseOf('release/2.1'), 'release/2.1')
    // cleaning would change it, and a changed name could be another branch's
    assert.equal(baseOf(`ghp_${'Ab1'.repeat(12)}`), undefined)
  })

  for (const [name, spec] of kinds) {
    it(`say the same of ${name}`, async () => {
      const outcome = outcomeOf(spec)
      const t = build({ outcome, publish: 'post' })
      await t.step()
      const comments = t.w.calls.flatMap(
        (call) => (call.input as { comments?: { body: string }[] }).comments ?? [],
      )
      assert.ok(comments.length > 0, JSON.stringify(t.w.calls))
      const record = buildReviewRecord({
        job: JOB,
        panel: outcome.panel,
        passUsage: [],
        step: {},
        now: 1,
      })
      const holding = holdingFindingsOf(record, {}, []).map((f) => ({
        id: f.id,
        key: f.key,
        storedIds: f.storedIds,
        fixFirst: f.fixFirst !== null,
      }))
      const text = pullDetail({ record, usage: [], holding })?.forAuthor ?? ''
      // the copy adds the place beside the title, and nothing else
      const same = text.replace(/(\*\*) \([^\n]*\)$/gm, '$1')
      for (const comment of comments)
        assert.ok(same.includes(comment.body), `${comment.body}\n---\n${text}`)
      assert.doesNotMatch(text, /\bI\b/)
    })
  }
})
