// One finding has one number on every surface: the chat's prompt, an answer's sources, `prowlet findings` and
// `prowlet dismiss-finding`. The record here stores its findings in the order they were made, which is not the
// severity order the findings view numbers them in, and two of them (a nit, a refuted finding) the view does not list.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { answerTurn } from '../../src/core/askRun.js'
import { holdingFindingsOf, isFindingId, labelsOf } from '../../src/core/findingDismissals.js'
import type { Ports } from '../../src/core/ports.js'
import type { KeptFinding, StoredReviewRecord, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NUMBER, REPO, answerText, record, rig, stream } from '../askRig.js'
import { fakePorts, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-12-09T10:05:00Z')
const REF = `${REPO}#${NUMBER}`
const WATCH_ALL = '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n'

const kept = (over: Partial<KeptFinding>): KeptFinding => ({
  id: 'F1',
  severity: 'minor',
  category: 'correctness',
  file: 'src/a.ts',
  line: 3,
  endLine: null,
  text: 'Title\nBody of the finding.',
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

/** Stored order F1, F2, F4, F5, F6; the view's order is F5, F6, F1, and the nit F2 is not listed (nor is F4, a refuted finding of the trace lens, unless the repository says it still holds). */
const FINDINGS: KeptFinding[] = [
  kept({
    id: 'F1',
    severity: 'minor',
    file: 'src/a.ts',
    text: 'Missing await on save\nThe save is not awaited.',
  }),
  kept({
    id: 'F2',
    severity: 'nit',
    lowered: false,
    file: 'src/n.ts',
    text: 'Rename this variable\nIt is unclear.',
  }),
  kept({
    id: 'F4',
    severity: 'major',
    file: 'src/c.ts',
    kept: false,
    lens: 'trace',
    verdict: 'refuted',
    text: 'Stale cache\nThe cache is read after a write.',
  }),
  kept({
    id: 'F5',
    severity: 'blocker',
    file: 'src/retry.ts',
    text: 'The retry never stops on a 4xx -&gt; it loops on required\\_reviewers\nIt retries forever.',
  }),
  kept({
    id: 'F6',
    severity: 'major',
    file: 'src/other.ts',
    text: 'The header is dropped\nIt is lost.',
  }),
]
const STORED: StoredReviewRecord = record({ findings: FINDINGS })

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const base = fakePorts({ clock: fixedClock(T0) })
  const ports: Ports = {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: WATCH_ALL }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
    },
  }
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
    version: '0',
  })
  return { code, out: out.join(''), err: err.join('') }
}

const seed = (): void => {
  store.saveCheck(
    {
      repo: REPO,
      number: NUMBER,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 300_000,
      fingerprint: null,
      detail: null,
    },
    {
      repo: REPO,
      number: NUMBER,
      headSha: STORED.headSha,
      baseSha: STORED.baseSha,
      baseRef: 'main',
      title: 'Add retry',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  store.saveReviewRecord(STORED)
}

describe('the number a finding has', () => {
  it('is the findings view number for a listed finding, and U1, U2 for the others, never a number that is another finding', () => {
    const holding = holdingFindingsOf(STORED, {}, [])
    assert.deepEqual(
      holding.map((h) => [h.id, h.storedIds]),
      [
        ['F1', ['F5']],
        ['F2', ['F6']],
        ['F3', ['F1']],
      ],
    )
    const labels = (settings: { refutedHoldsApproval?: boolean }) =>
      [...labelsOf(STORED.findings, holdingFindingsOf(STORED, settings, []))].map(([stored, l]) => [
        stored,
        l.label,
        l.numbered,
      ])
    assert.deepEqual(labels({}), [
      ['F1', 'F3', true],
      ['F2', 'U1', false],
      ['F4', 'U2', false],
      ['F5', 'F1', true],
      ['F6', 'F2', true],
    ])
    assert.deepEqual(labels({ refutedHoldsApproval: true }), [
      ['F1', 'F4', true],
      ['F2', 'U1', false],
      ['F4', 'F3', true],
      ['F5', 'F1', true],
      ['F6', 'F2', true],
    ])
    for (const l of labelsOf(STORED.findings, holdingFindingsOf(STORED, {}, [])).values())
      assert.equal(isFindingId(l.label), l.numbered)
  })
})

describe('one finding, one number on every surface', () => {
  const cited = [
    { kind: 'finding', id: 'F1' },
    { kind: 'finding', id: 'F3' },
    { kind: 'finding', id: 'U1' },
    { kind: 'finding', id: 'U2' },
    { kind: 'finding', id: 'F5' },
  ]

  it('gives the prompt, the answer sources and prowlet findings the same number, and drops a stored id that is another finding now', async () => {
    const world = rig({ record: STORED, replies: [stream(answerText('It loops.', cited))] })
    const result = await answerTurn(world.deps, {
      repo: REPO,
      number: NUMBER,
      question: 'What loops?',
    })
    assert.equal(result.kind, 'answered')
    if (result.kind !== 'answered') return
    const prompt = world.runs[0]?.options.stdin ?? ''
    assert.match(prompt, /^F1 \[blocker, correctness\] src\/retry\.ts:3 /m)
    assert.match(prompt, /^F2 \[major, correctness\] src\/other\.ts:3 /m)
    assert.match(prompt, /^F3 \[minor, correctness\] src\/a\.ts:3 /m)
    assert.match(prompt, /^U1 \[nit, correctness\] src\/n\.ts:3 /m)
    assert.match(prompt, /^U2 \[major, correctness\] src\/c\.ts:3 \(refuted by the verifier\)/m)
    assert.doesNotMatch(prompt, /^F5 /m)
    assert.doesNotMatch(prompt, /^F6 /m)
    assert.equal(result.dropped, 1, 'F5 is only a stored id, no longer a name in the chat')
    assert.deepEqual(
      result.sources.map((s) => (s.kind === 'finding' ? [s.id, s.file, s.numbered] : null)),
      [
        ['F1', 'src/retry.ts', true],
        ['F3', 'src/a.ts', true],
        ['U1', 'src/n.ts', false],
        ['U2', 'src/c.ts', false],
      ],
    )
    const stored = JSON.parse(result.outcome.sources ?? '[]') as { title: string }[]
    assert.equal(
      stored[0]?.title,
      'The retry never stops on a 4xx -&gt; it loops on required\\_reviewers',
    )

    seed()
    const listed = (await run('findings', REF)).out
    assert.match(
      listed,
      /^ {2}F1 {2}blocker {2}src\/retry\.ts {2}The retry never stops on a 4xx -> it loops on required_reviewers$/m,
    )
    assert.match(listed, /^ {2}F2 {2}major {2}src\/other\.ts {2}The header is dropped$/m)
    assert.match(listed, /^ {2}F3 {2}minor {2}src\/a\.ts {2}Missing await on save$/m)
    assert.doesNotMatch(listed, /&gt;|\\_/, 'the escaping is undone in the terminal')
    assert.doesNotMatch(listed, /Rename this|Stale cache/)
  })

  it('dismisses the finding the chat named, and refuses a label the view does not list', async () => {
    seed()
    const refused = await run('dismiss-finding', REF, 'U1', '--reason', 'not a real finding')
    assert.notEqual(refused.code, 0)
    assert.deepEqual(store.listDismissals(REPO, NUMBER), [])

    const done = await run('dismiss-finding', REF, 'F1', '--reason', 'retry is bounded elsewhere')
    assert.equal(done.code, 0)
    assert.match(
      done.out,
      /^dismissed F1 \(The retry never stops on a 4xx -> it loops on required_reviewers\)/,
    )
    const [dismissal] = store.listDismissals(REPO, NUMBER)
    assert.match(dismissal?.title ?? '', /^The retry never stops on a 4xx/)
  })
})

describe('a question that counts as a minor', () => {
  const holding = (over: Partial<KeptFinding>) =>
    holdingFindingsOf(
      {
        createdAt: T0,
        postedKind: 'comment',
        findings: [kept({ id: 'F1', kept: false, verdict: 'unsure', ...over })],
      },
      {},
      [],
    )[0]

  it('is a plain minor question only: not a major one, one of the security lens, a claim about security or a standing finding', () => {
    assert.equal(holding({})?.kind, 'question')
    assert.equal(holding({})?.countsAsMinor, true)
    assert.equal(holding({ severity: 'major' })?.countsAsMinor, false)
    assert.equal(holding({ severity: 'blocker' })?.countsAsMinor, false)
    assert.equal(
      holding({ category: 'security' })?.countsAsMinor,
      true,
      'not from the security lens',
    )
    assert.equal(holding({ category: 'security', severity: 'major' })?.countsAsMinor, false)
    assert.equal(holding({ lens: 'security' })?.countsAsMinor, false)
    assert.equal(holding({ lens: 'intent' })?.countsAsMinor, true)
    assert.equal(holding({ claim: true })?.countsAsMinor, true)
    assert.equal(holding({ lens: 'intent', severity: 'major' })?.countsAsMinor, false)
    assert.equal(holding({ claim: true, severity: 'major' })?.countsAsMinor, false)
    assert.equal(holding({ claim: true, category: 'security' })?.countsAsMinor, false)
    assert.equal(holding({ kept: true, verdict: 'confirmed' })?.countsAsMinor, false)
  })
})
