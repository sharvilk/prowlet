// Findings the posted Comment shows as one problem: `prowlet findings` marks them and a dismissal names the others
// that still hold. Display only: numbers, ratings, dismissals and what holds an approval stay as they were.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { windowActions } from '../../src/core/command-window.js'
import { earlierFindingsOf, splitDismissedEarlier } from '../../src/core/earlierFindings.js'
import {
  findingsViewOf,
  holdingFindingsOf,
  holdsWithoutDismissal,
  labelsOf,
  liveDismissals,
  refOf,
} from '../../src/core/findingDismissals.js'
import type { Ports } from '../../src/core/ports.js'
import type {
  KeptFinding,
  NewJob,
  NewReviewRecord,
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
  /; (F\d+ \([a-z]+(, security)?\)(,| and)? ?.*(is|are) the same problem and still holds?\b.*)/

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
      /; F1 \(major\) is the same problem and still holds the approval; dismiss it too if it is not a problem; nothing changes on GitHub/,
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
      /; F2 \(major, security\) and F3 \(minor\) are the same problem and still hold the approval; dismiss them too if they are not a problem; nothing changes on GitHub/,
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })

  it('names only the ones still holding', async () => {
    grouped()
    await dismiss('F3')
    const done = await dismiss('F1')
    assert.match(
      done.out,
      /; F2 \(major, security\) is the same problem and still holds the approval; dismiss it too if it is not a problem; nothing changes on GitHub/,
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
        rows.map(({ sameProblemWith: _a, sameProblemAs: _b, ...rest }) => rest)
      const unlinked = holdingFindingsOf(plain, {}, [])
      if (unlinked.length === list.length) assert.deepEqual(strip(list), strip(unlinked))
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
    assert.equal(holdsWithoutDismissal(rec, {}, rows), true)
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
