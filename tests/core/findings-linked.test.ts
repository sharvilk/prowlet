// Findings the posted Comment shows as one problem: `prowlet findings` marks them and a dismissal names the others
// that still hold. Display only: numbers, ratings, dismissals and what holds an approval stay as they were.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { windowActions } from '../../src/core/command-window.js'
import { earlierFindingsOf, splitDismissedEarlier } from '../../src/core/earlierFindings.js'
import type { HoldingFinding } from '../../src/core/findingDismissals.js'
import {
  findingsViewOf,
  holdingFindingsOf,
  holdAgainReason,
  labelsOf,
  linkedStillHolding,
  liveDismissals,
  refOf,
  sameProblemSentence,
} from '../../src/core/findingDismissals.js'
import type { Ports } from '../../src/core/ports.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type {
  KeptFinding,
  NewJob,
  NewReviewRecord,
  StoredDismissal,
  WatchStore,
} from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-12-09T10:05:00Z')
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
const WATCH_ALL = '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n'
const HEAD = 'a'.repeat(40)

let store: WatchStore
let tokenReads: number
let githubCalls: number
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  tokenReads = 0
  githubCalls = 0
})
afterEach(() => {
  assert.equal(tokenReads, 0)
  assert.equal(githubCalls, 0)
  store.close()
})

function ports(config = WATCH_ALL): Ports {
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: config }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      github: () => {
        githubCalls++
        throw new Error('no GitHub in this test')
      },
      tokens: () => ({
        get: () => {
          tokenReads++
          return Promise.resolve(FAKE_TOKEN)
        },
        invalidate: () => undefined,
      }),
    },
  }
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports(), {
    version: '0',
  })
  return { code, out: out.join(''), err: err.join('') }
}

const kept = (over: Partial<KeptFinding>): KeptFinding => ({
  id: 'x',
  severity: 'major',
  category: 'correctness',
  file: 'src/a.ts',
  line: 11,
  endLine: null,
  text: 'The loop skips the last row\nThe final page is never shown.',
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

const record = (over: Partial<NewReviewRecord> = {}): NewReviewRecord => ({
  jobId: 1,
  repo: 'acme/api',
  number: 412,
  headSha: HEAD,
  baseSha: 'b'.repeat(40),
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings: [
    kept({ id: 'f1' }),
    kept({
      id: 'f2',
      severity: 'minor',
      file: 'src/b.ts',
      text: 'The retry charges twice\nA failed call is repeated.',
    }),
  ],
  draftText: null,
  coverage: { readInFull: ['src/a.ts'], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'comment',
  reviewId: null,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: T0 - 60_000,
  ...over,
})

const job = (n: number): NewJob => ({
  repo: 'acme/api',
  number: n,
  headSha: HEAD,
  baseSha: 'c'.repeat(40),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
})
const enqueue = (n: number): void => {
  store.saveCheck(
    {
      repo: 'acme/api',
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * 60_000,
      fingerprint: null,
      detail: null,
    },
    job(n),
  )
}

const place = (id: string, file: string, over: Partial<KeptFinding> = {}): KeptFinding =>
  kept({ id, file, text: `The same slip in ${file}\nThe slip is repeated in ${file}.`, ...over })

const seed = (findings: KeptFinding[], over: Partial<NewReviewRecord> = {}): void => {
  enqueue(412)
  store.saveReviewRecord(record({ findings, ...over }))
}
const findings = async (): Promise<string> => (await run('findings', 'acme/api#412')).out
const dismiss = (id: string, ...more: string[]): ReturnType<typeof run> =>
  run('dismiss-finding', 'acme/api#412', id, '--reason', 'by design', ...more)
const marks = (out: string): string[] =>
  out
    .split('\n')
    .flatMap((l) => (/same problem as (F\d+)/.exec(l) ? [l.trim().split(/\s+/)[0] as string] : []))
const SENTENCE =
  /; (\d+ more findings? (is|are) the same problem and still holds? the approval: F\d+ .*)/

describe('prowlet findings marks the findings that are one problem', () => {
  it('a review with no links reads as before', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts')])
    const out = await findings()
    assert.doesNotMatch(out, /same problem|problem/)
    assert.match(
      out,
      /^acme\/api#412: 2 of 2 findings hold the approval in its newest review \(head aaaaaaa\)\n/,
    )
  })

  it('a pair: the second says so, and the first line tells problems from findings', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })])
    const out = await findings()
    assert.match(
      out,
      /2 of 2 findings hold the approval in its newest review \(head aaaaaaa\): 1 problem\n/,
    )
    assert.deepEqual(marks(out), ['F2'])
    assert.match(
      out,
      /F2 {2}major {2}src\/p2\.ts {2}The same slip in src\/p2\.ts {4}same problem as F1\n/,
    )
  })

  it('a chain and a star: every member after the first points at the first', async () => {
    seed([
      place('f1', 'src/p1.ts'),
      place('f2', 'src/p2.ts', { sameAs: 'f1' }),
      place('f3', 'src/p3.ts', { sameAs: 'f2' }),
    ])
    assert.deepEqual(marks(await findings()), ['F2', 'F3'])
    assert.match(await findings(), /same problem as F1\n[^]*same problem as F1\n/)
    store.saveReviewRecord(
      record({
        jobId: 2,
        createdAt: T0 - 1000,
        findings: [
          place('f1', 'src/p1.ts'),
          place('f2', 'src/p2.ts', { sameAs: 'f1' }),
          place('f3', 'src/p3.ts', { sameAs: 'f1' }),
          place('f4', 'src/p4.ts', { sameAs: 'f1' }),
          place('f5', 'src/p5.ts'),
        ],
      }),
    )
    const out = await findings()
    assert.deepEqual(marks(out), ['F2', 'F3', 'F4'])
    assert.match(out, /4 of 5 findings|5 of 5 findings/)
    assert.match(out, /: 2 problems\n/)
  })

  it('a link to a missing id and a cycle mark nothing wrong and do not throw', async () => {
    seed([place('f1', 'src/p1.ts', { sameAs: 'zz' })])
    assert.deepEqual(marks(await findings()), [])
    seed(
      [
        place('f1', 'src/p1.ts', { sameAs: 'f1' }),
        place('f2', 'src/p2.ts', { sameAs: 'f3' }),
        place('f3', 'src/p3.ts', { sameAs: 'f2' }),
      ],
      { jobId: 3, createdAt: T0 - 500 },
    )
    assert.deepEqual(marks(await findings()), ['F3'])
  })

  it('a refuted member that holds, and one a note set aside, are not marked', async () => {
    seed([
      place('f1', 'src/p1.ts'),
      place('f2', 'src/p2.ts', { sameAs: 'f1', kept: false, verdict: 'refuted' }),
      place('f3', 'src/p3.ts', { sameAs: 'f1', noteAside: 'm-0a1b2c3d' as never }),
    ])
    const out = await findings()
    assert.deepEqual(marks(out), [])
    assert.match(out, /F3 {2}major {2}src\/p2\.ts/)
  })

  it('a dismissed member keeps its mark and its own dismissal', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })])
    const done = await dismiss('F2')
    assert.equal(done.code, 0)
    assert.match(
      done.out,
      /; 1 more finding is the same problem and still holds the approval: F1 \(major\); dismiss it too if it is not a problem; nothing changes on GitHub/,
    )
    const out = await findings()
    assert.match(out, /1 of 2 findings hold the approval/)
    assert.doesNotMatch(out, /problems?\n/)
    assert.deepEqual(marks(out), ['F2'])
    assert.match(out, /dismissed by you/)
  })
})

describe('a dismissal names the others of the same problem that still hold', () => {
  const grouped = (): void =>
    seed([
      place('f1', 'src/p1.ts'),
      place('f2', 'src/p2.ts', {
        sameAs: 'f1',
        severity: 'major',
        lens: 'security',
        category: 'security',
      }),
      place('f3', 'src/p3.ts', { sameAs: 'f1', severity: 'minor' }),
    ])

  it('says a security one is security, with its rating, and counts nothing as dismissed', async () => {
    grouped()
    const done = await dismiss('F1')
    assert.equal(done.code, 0)
    assert.match(
      done.out,
      /; 2 more findings are the same problem and still hold the approval: F2 \(major, security\) and F3 \(minor\); dismiss them too if they are not a problem; nothing changes on GitHub/,
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })

  it('names only the ones still holding', async () => {
    grouped()
    await dismiss('F3')
    const done = await dismiss('F1')
    assert.match(
      done.out,
      /; 1 more finding is the same problem and still holds the approval: F2 \(major, security\); dismiss it too if it is not a problem; nothing changes on GitHub/,
    )
    const last = await dismiss('F2')
    assert.doesNotMatch(last.out, /same problem/)
  })

  it('the window answers with the same sentence', async () => {
    grouped()
    const actions = windowActions({
      args: [],
      io: { out: () => undefined, err: () => undefined },
      ports: ports(),
    })
    const done = await actions.dismissFinding(
      'acme/api',
      412,
      'F1',
      'by design',
      {
        head: HEAD,
        ref: refOf(
          earlierFindingsOf(store.getLatestReviewRecord('acme/api', 412), {})[0]!.key,
          'major',
          false,
        ),
      },
      false,
    )
    assert.match(done.message, SENTENCE)
    assert.match(done.message, /F2 \(major, security\)/)
  })

  it('a finding with no link gets no sentence', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts')])
    assert.doesNotMatch((await dismiss('F1')).out, /same problem/)
  })
})

describe('the display changes nothing else', () => {
  const records: KeptFinding[][] = [
    [
      place('f1', 'src/p1.ts'),
      place('f2', 'src/p2.ts', { sameAs: 'f1', lens: 'security', category: 'security' }),
    ],
    [
      place('f1', 'src/p1.ts', { severity: 'minor' }),
      place('f2', 'src/p2.ts', { sameAs: 'f1' }),
      place('f3', 'src/p3.ts', { sameAs: 'f2' }),
    ],
    [
      place('f1', 'src/p1.ts'),
      place('f2', 'src/p2.ts', { sameAs: 'f1', kept: false, verdict: 'refuted' }),
    ],
    [
      place('f1', 'src/p1.ts'),
      place('f2', 'src/p2.ts'),
      place('f3', 'src/p3.ts', { sameAs: 'f1', severity: 'minor' }),
    ],
  ]

  it('numbers, ratings and what holds are the records without links would give, in every view', () => {
    for (const findings of records) {
      const rec = record({ findings })
      const plain = record({
        findings: findings.map(({ sameAs: _link, ...rest }) => rest),
      })
      const list = holdingFindingsOf(rec, {}, [])
      const earlier = earlierFindingsOf(rec, {})
      assert.deepEqual(
        list.map((f) => [
          f.id,
          f.key,
          f.severity,
          f.security,
          f.kind,
          f.dismissed,
          f.setAsideByNote,
        ]),
        earlier.map((e, i) => [
          `F${i + 1}`,
          e.key,
          e.severity,
          e.category === 'security' || e.lens === 'security',
          e.kind,
          null,
          null,
        ]),
      )
      const strip = (rows: ReturnType<typeof holdingFindingsOf>): unknown[] =>
        rows.map(({ sameProblemWith: _a, sameProblemAs: _b, fixFirst: _c, ...rest }) => rest)
      const unlinked = holdingFindingsOf(plain, {}, [])
      if (unlinked.length === list.length) {
        assert.deepEqual(strip(list), strip(unlinked))
        // linked findings are one entry of the review: one to fix first marks them all, and nothing else does
        const alone = new Map(unlinked.map((row) => [row.id, row.fixFirst !== null]))
        for (const row of list) {
          const group = [row.id, ...row.sameProblemWith]
          assert.equal(
            row.fixFirst !== null,
            group.some((id) => alone.get(id) === true),
            row.id,
          )
        }
      }
      const view = findingsViewOf(rec, {}, [])
      assert.deepEqual(
        view?.holding.map((f) => f.id),
        list.map((f) => f.id),
      )
      const labels = labelsOf(rec.findings, list)
      for (const f of list)
        for (const stored of f.storedIds) assert.equal(labels.get(stored)?.label, f.id)
    }
  })

  it('a dismissal stores exactly one row for the finding chosen, and the approval decision is the unlinked one', async () => {
    seed(records[0] as KeptFinding[])
    await dismiss('F1')
    const rows = store.listDismissals('acme/api', 412)
    const rec = store.getLatestReviewRecord('acme/api', 412)!
    const first = earlierFindingsOf(rec, {})[0]!
    assert.deepEqual(
      rows.map((r) => [r.fingerprint, r.severity, r.security, r.reason, r.revokedAt]),
      [[first.key, first.severity, false, 'by design', null]],
    )
    const live = liveDismissals(rows)
    const facts = new Map(
      [...live].map(([k, d]) => [
        k,
        { at: d.dismissedAt, severity: d.severity, security: d.security },
      ]),
    )
    assert.deepEqual(
      splitDismissedEarlier(earlierFindingsOf(rec, {}), facts).open.map((e) => e.path),
      ['src/p2.ts'],
    )
    assert.equal(holdAgainReason(rec, {}, rows), 'dismissal')
    const undone = await run('undismiss-finding', 'acme/api#412', 'F1')
    assert.equal(undone.code, 0)
    assert.doesNotMatch(undone.out, /same problem/)
    assert.equal(store.listDismissals('acme/api', 412)[0]?.revokedAt, T0)
  })
})

describe('the reviewer’s probes, again', () => {
  it('a dismissal covers one finding, so no member shows as a gone row and an undo is the finding it names', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })])
    await dismiss('F1')
    const out = await findings()
    assert.doesNotMatch(out, /not in the newest review|D1/)
    const undone = await run('undismiss-finding', 'acme/api#412', 'D1')
    assert.equal(undone.code, 1)
  })

  it('a new place of a dismissed group holds and can be dismissed', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })])
    await dismiss('F1')
    store.saveReviewRecord(
      record({
        jobId: 2,
        createdAt: T0 - 1000,
        findings: [
          place('f1', 'src/p1.ts'),
          place('f2', 'src/p2.ts', { sameAs: 'f1' }),
          place('f3', 'src/p3.ts', { sameAs: 'f1' }),
        ],
      }),
    )
    const out = await findings()
    assert.match(out, /F3 .*same problem as F1/)
    assert.match(out, /2 of 3 findings hold/)
    assert.equal((await dismiss('F3')).code, 0)
  })

  it('a refuted member that holds is its own finding and is listed', async () => {
    seed([
      place('f1', 'src/p1.ts'),
      place('f3', 'src/p3.ts', { sameAs: 'f1', kept: false, verdict: 'refuted' }),
    ])
    const out = await findings()
    assert.match(out, /F2 .*src\/p3\.ts/)
    assert.match(out, /2 of 2 findings/)
  })

  it('a member a note set aside stands on its own rating, and the first one set aside does not hide the others', async () => {
    seed([
      place('f1', 'src/p1.ts', { noteAside: 'm-0a1b2c3d' as never }),
      place('f2', 'src/p2.ts', { sameAs: 'f1' }),
    ])
    const out = await findings()
    assert.match(out, /1 of 2 findings hold/)
    assert.match(out, /set aside by note m-0a1b2c3d/)
  })

  it('a nit that links two held findings joins them as the Comment does', async () => {
    seed([
      place('f1', 'src/p1.ts'),
      place('n', 'src/n.ts', { severity: 'nit', sameAs: 'f1', lowered: false }),
      place('f3', 'src/p3.ts', { sameAs: 'n' }),
    ])
    assert.deepEqual(marks(await findings()), ['F2'])
  })
})

const unlisted = (id: string, over: Partial<HoldingFinding> = {}): HoldingFinding => ({
  id,
  key: `k-${id}`,
  severity: 'major',
  category: 'correctness',
  path: 'src/a.ts',
  title: 'T',
  kind: 'blocking',
  security: false,
  countsAsMinor: false,
  fixFirst: null,
  ref: 'r',
  dismissed: null,
  raised: null,
  setAsideByNote: null,
  storedIds: [],
  siblings: [],
  sameProblemWith: [],
  sameProblemAs: null,
  restsRequest: false,
  ...over,
})

describe('which findings still hold, as the sentence counts them', () => {
  it('leaves out a dismissed member, a member a note set aside, and one the same dismissal already reaches', () => {
    const first = unlisted('F1', { sameProblemWith: ['F2', 'F3', 'F4', 'F5'], siblings: ['F5'] })
    const list = [
      first,
      unlisted('F2'),
      unlisted('F3', { dismissed: { reason: 'r', at: 1 } }),
      unlisted('F4', { setAsideByNote: 'm-0a1b2c3d' }),
      unlisted('F5'),
    ]
    assert.deepEqual(
      linkedStillHolding(list, first).map((f) => f.id),
      ['F2'],
    )
  })

  it('--include-same-title does not name the sibling it already covers', async () => {
    seed([
      place('f1', 'src/p1.ts', { text: 'Same title\nFirst body of it.' }),
      place('f2', 'src/p1.ts', { text: 'Same title\nAnother body of it.', sameAs: 'f3' }),
      place('f3', 'src/p3.ts', { sameAs: 'f1' }),
    ])
    const done = await dismiss('F1', '--include-same-title')
    assert.equal(done.code, 0)
    assert.match(
      done.out,
      /1 more finding is the same problem and still holds the approval: F3 \(major\);/,
    )
    assert.doesNotMatch(done.out, /F2 \(/)
  })

  it('a question is never one problem with the findings that stand, so linking to it makes no group', async () => {
    seed([
      place('f1', 'src/p1.ts', { kept: false, verdict: 'unsure' }),
      place('f2', 'src/p2.ts', { sameAs: 'f1' }),
      place('f3', 'src/p3.ts', { sameAs: 'f1' }),
    ])
    const out = await findings()
    assert.deepEqual(marks(out), [])
    assert.match(out, /F3 .*p1\.ts/)
  })

  it('two findings that stand and are linked to each other are one problem, a question linked to them is not', async () => {
    seed([
      place('f1', 'src/p1.ts', { kept: false, verdict: 'unsure' }),
      place('f2', 'src/p2.ts', { sameAs: 'f1' }),
      place('f3', 'src/p3.ts', { sameAs: 'f2' }),
    ])
    const out = await findings()
    assert.deepEqual(marks(out), ['F2'])
    assert.match(out, /F3 .*p1\.ts/)
  })

  it('a record that kept fold_duplicates off has no groups, whatever the setting is now', async () => {
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })], {
      coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [], foldDuplicates: false },
    })
    assert.deepEqual(marks(await findings()), [])
    assert.doesNotMatch((await dismiss('F1')).out, /same problem/)
  })

  it('an older record takes the setting now, as the window does', async () => {
    const off =
      '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n[publishing]\nfold_duplicates = false\n'
    seed([place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })])
    const out: string[] = []
    const code = await main(
      ['findings', 'acme/api#412'],
      { out: (t) => out.push(t), err: () => undefined },
      ports(off),
      { version: '0' },
    )
    assert.equal(code, 0)
    assert.deepEqual(marks(out.join('')), [])
  })
})

describe('one function for the page and the marks', () => {
  const live = (fingerprint: string, at: number): StoredDismissal => ({
    fingerprint,
    title: 't',
    reason: 'r',
    severity: 'major',
    security: false,
    headSha: HEAD,
    dismissedAt: at,
    revokedAt: null,
  })

  it('a finding dismissed before the review was kept is not one of its problems, as in the window', async () => {
    const list = [place('f1', 'src/p1.ts'), place('f2', 'src/p2.ts', { sameAs: 'f1' })]
    const rec = record({ findings: list })
    const key = earlierFindingsOf(rec, {})[0]?.key as string
    // made before the review was kept, and the record carries no mark
    const dismissals = [live(key, rec.createdAt - 1000)]
    const view = holdingFindingsOf(rec, {}, dismissals)
    assert.deepEqual(
      view.map((f) => [f.id, f.sameProblemAs, f.sameProblemWith]),
      [
        ['F1', null, []],
        ['F2', null, []],
      ],
    )
  })

  it('stored findings joined into one finding that fold into two entries make one problem of the entries', () => {
    const a = place('f1', 'src/p1.ts')
    const b = place('f2', 'src/p2.ts')
    const c = place('f3', 'src/p1.ts', { sameAs: 'f2' })
    const view = holdingFindingsOf(record({ findings: [a, b, c] }), {}, [])
    assert.deepEqual(
      view.map((f) => [f.id, f.storedIds.join('+'), f.sameProblemWith.join(',')]),
      [
        ['F1', 'f1+f3', 'F2'],
        ['F2', 'f2', 'F1'],
      ],
    )
  })

  // What the window's page shows, read from its own entries: the holding findings that stand in one entry.
  const pageGroups = (
    rec: NewReviewRecord,
    dismissals: readonly StoredDismissal[],
    settings: Parameters<typeof holdingFindingsOf>[1],
    fold: boolean | undefined,
  ): { page: string[]; marks: string[] } => {
    const holding = holdingFindingsOf(rec, settings, dismissals, fold)
    const detail = pullDetail({
      record: rec,
      usage: [],
      holding: holding.map((f) => ({ id: f.id, key: f.key, storedIds: f.storedIds })),
      ...(fold === undefined ? {} : { foldDuplicates: fold }),
      dismissals,
    })
    const entries = new Map<string, Set<string>>()
    for (const d of detail?.findings ?? []) {
      if (d.holdId === null) continue
      const entry =
        d.posted === 'folded' && d.foldedInto !== null
          ? d.foldedInto
          : d.posted === 'listed' || d.posted === 'question'
            ? d.id
            : null
      if (entry === null) continue
      entries.set(entry, (entries.get(entry) ?? new Set()).add(d.holdId))
    }
    // holding findings that share an entry are one problem
    const merged: Set<string>[] = []
    for (const group of entries.values()) {
      const touching = merged.filter((m) => [...group].some((id) => m.has(id)))
      const joined = new Set(group)
      for (const m of touching) {
        for (const id of m) joined.add(id)
        merged.splice(merged.indexOf(m), 1)
      }
      merged.push(joined)
    }
    const canon = (sets: Iterable<Iterable<string>>): string[] =>
      [...sets]
        .map((g) => [...g].sort().join('+'))
        .filter((g) => g.includes('+'))
        .sort()
    return {
      page: canon(merged),
      marks: canon(holding.map((f) => [f.id, ...f.sameProblemWith])).filter(
        (g, i, all) => all.indexOf(g) === i,
      ),
    }
  }

  it('on generated records the marks are the page’s entries', () => {
    let seedValue = 20261216
    const next = (n: number): number => {
      seedValue = (Math.imul(seedValue, 1664525) + 1013904223) >>> 0
      return seedValue % n
    }
    const severities = ['blocker', 'major', 'minor', 'nit'] as const
    let records = 0
    let grouped = 0
    let withMerged = 0
    let withDismissals = 0
    for (let n = 0; n < 1500; n++) {
      const count = 1 + next(14)
      const list: KeptFinding[] = []
      for (let i = 0; i < count; i++) {
        const file = `src/f${next(4)}.ts`
        const kind = next(10)
        const finding = place(`f${i + 1}`, file, {
          severity: severities[next(4)] as KeptFinding['severity'],
          text: `Slip ${next(3)} in ${file}\nBody ${next(2)}.`,
          lens: next(5) === 0 ? 'security' : 'correctness',
          ...(kind === 0 ? { kept: false, verdict: 'refuted' as const } : {}),
          ...(kind === 1 ? { kept: false, verdict: 'unsure' as const } : {}),
          ...(kind === 2 ? { lowered: true } : {}),
          ...(kind === 3 ? { dismissed: true as const } : {}),
          ...(kind === 4 ? { noteAside: 'm-0a1b2c3d' as never } : {}),
          ...(next(3) === 0 ? { sameAs: `f${1 + next(count)}` } : {}),
        })
        list.push(finding)
      }
      const fold = [undefined, true, false][next(3)]
      const rec = record({
        findings: list,
        postedKind: next(2) === 0 ? 'comment' : 'draft',
        coverage: {
          readInFull: [],
          diffOnly: [],
          deleted: [],
          binary: [],
          ...(next(2) === 0 ? { foldDuplicates: next(2) === 0 } : {}),
        },
      })
      const keys = earlierFindingsOf(rec, {
        refutedHoldsApproval: 'all',
        loweredHoldsApproval: true,
      }).map((f) => f.key)
      const dismissals = keys.flatMap((key) =>
        next(4) === 0 ? [live(key, rec.createdAt + (next(2) === 0 ? -1000 : 1000))] : [],
      )
      const settings =
        next(2) === 0 ? {} : { refutedHoldsApproval: 'all', loweredHoldsApproval: true }
      const got = pageGroups(rec, dismissals, settings, fold)
      assert.deepEqual(got.marks, got.page, JSON.stringify({ list, fold, dismissals, settings }))
      records++
      if (got.page.length > 0) grouped++
      if (holdingFindingsOf(rec, settings, dismissals, fold).some((f) => f.storedIds.length > 1))
        withMerged++
      if (dismissals.length > 0) withDismissals++
    }
    assert.equal(records, 1500)
    assert.ok(grouped > 150, `records with a group: ${grouped}`)
    assert.ok(withMerged > 100, `records with a joined finding: ${withMerged}`)
    assert.ok(withDismissals > 300, `records with dismissals: ${withDismissals}`)
    console.log(
      `parity: ${records} records, ${grouped} with a group, ${withMerged} with a joined finding, ${withDismissals} with dismissals`,
    )
  })
})

describe('the sentence keeps its claim at every size', () => {
  const longTitle = (file: string): string =>
    `${'A long title about the same slip '.repeat(5).slice(0, 150)} ${file}`
  const group = (size: number): KeptFinding[] =>
    Array.from({ length: size }, (_, i) =>
      place(`f${i + 1}`, `src/p${i + 1}.ts`, {
        text: `${longTitle(`p${i + 1}`)}\nThe slip is repeated.`,
        lens: 'security',
        category: 'security',
        ...(i === 0 ? {} : { sameAs: 'f1' }),
      }),
    )
  const claim = (more: number): RegExp =>
    new RegExp(
      `${more} more finding${more === 1 ? ' is' : 's are'} the same problem and still hold${more === 1 ? 's' : ''} the approval: F2 \\(`,
    )

  for (const [size, more] of [
    [2, 1],
    [6, 5],
    [12, 11],
  ] as const) {
    it(`a group of ${size}: the command, the window and --remember say ${more} more first`, async () => {
      seed(group(size))
      const done = await dismiss('F1')
      assert.match(done.out, claim(more))
      assert.match(done.out, /nothing changes on GitHub/)
      const names = (done.out.match(/F\d+ \(blocker|F\d+ \(major/g) ?? []).length
      assert.equal(names, Math.min(more, 4))
      if (more > 4) assert.match(done.out, new RegExp(`and ${more - 4} more; dismiss them too`))
      assert.equal(sameProblemSentence([]), '')
    })

    it(`a group of ${size}: the window's answer, cut at 400 characters, still has the claim`, async () => {
      seed(group(size))
      const actions = windowActions({
        args: [],
        io: { out: () => undefined, err: () => undefined },
        ports: ports(),
      })
      const first = earlierFindingsOf(store.getLatestReviewRecord('acme/api', 412), {})[0]!
      for (const remember of [false, true]) {
        const done = await actions.dismissFinding(
          'acme/api',
          412,
          'F1',
          'by design',
          { head: HEAD, ref: refOf(first.key, 'major', true) },
          false,
          remember,
        )
        assert.ok(done.message.length <= 400)
        assert.match(done.message, claim(more), `remember ${remember}: ${done.message}`)
        for (const dismissal of store.listDismissals('acme/api', 412))
          store.revokeDismissal('acme/api', 412, dismissal.fingerprint, T0)
      }
    })
  }

  it('security findings are named first, and at most four', () => {
    const others = [
      unlisted('F2'),
      unlisted('F3'),
      unlisted('F4', { severity: 'minor' }),
      unlisted('F5'),
      unlisted('F6', { security: true, severity: 'blocker' }),
      unlisted('F7'),
    ]
    assert.equal(
      sameProblemSentence(others),
      '6 more findings are the same problem and still hold the approval: F6 (blocker, security), F2 (major), F3 (major), F4 (minor) and 2 more; dismiss them too if they are not a problem.',
    )
  })
})
