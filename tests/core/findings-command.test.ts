// `prowlet findings`, `prowlet dismiss-finding` and `prowlet undismiss-finding` against a real in-memory state
// database: the ids, what each refusal says, what a dismissal writes and queues, the cleaning and the cap on the
// reason, pull requests kept apart, and that GitHub and the token are never touched.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { FINDING_DISMISSED_LOG, FINDING_UNDISMISSED_LOG } from '../../src/core/command-findings.js'
import { windowActions } from '../../src/core/command-window.js'
import { REASON_MAX, refOf } from '../../src/core/findingDismissals.js'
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
afterEach(() => store.close())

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

const seedPull = (): void => {
  enqueue(412)
  store.saveReviewRecord(record())
}

describe('prowlet findings', () => {
  it('lists the findings that hold the approval with stable ids, most severe first', async () => {
    seedPull()
    const { code, out, err } = await run('findings', 'acme/api#412')
    assert.equal(code, 0)
    assert.equal(err, '')
    assert.equal(
      out,
      [
        'acme/api#412: 2 of 2 findings hold the approval in its newest review (head aaaaaaa)',
        '  F1  major  src/a.ts  The loop skips the last row',
        '  F2  minor  src/b.ts  The retry charges twice',
        '',
      ].join('\n'),
    )
    assert.equal((await run('findings', 'acme/api#412')).out, out, 'the ids stay the same')
  })

  it('says so when no finding holds, and when the pull request has no record', async () => {
    store.saveReviewRecord(record({ findings: [] }))
    const none = await run('findings', 'acme/api#412')
    assert.equal(none.code, 0)
    assert.match(none.out, /no finding holds the approval in its newest review/)
    const missing = await run('findings', 'acme/api#999')
    assert.equal(missing.code, 1)
    assert.equal(
      missing.err,
      'prowlet: acme/api#999 has no review record on this Mac, so it has no findings\n',
    )
  })

  it('refuses arguments that are not one pull request', async () => {
    for (const argv of [['findings'], ['findings', 'acme/api'], ['findings', 'acme/api#1', 'x']]) {
      const { code, err } = await run(...argv)
      assert.equal(code, 2, argv.join(' '))
      assert.equal(err, 'prowlet: usage: prowlet findings <owner/repo#N>\n')
    }
  })
})

describe('prowlet dismiss-finding', () => {
  it('dismisses one finding on this Mac only, says what happens next, writes one log line and queues a review', async () => {
    seedPull()
    const { code, out, err } = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'the last row is a footer by design',
    )
    assert.equal(code, 0)
    assert.equal(err, '')
    assert.match(
      out,
      /^dismissed F1 \(The loop skips the last row\) of acme\/api#412 on this Mac only: /,
    )
    assert.match(out, /the next review of it will not hold the approval on it/)
    assert.match(out, /nothing changes on GitHub until the next review posts/)
    assert.match(
      out,
      /asking for a review of it: acme\/api#412 was already queued; it now goes ahead/,
    )
    assert.equal(out.split('\n').length, 2, 'one line')

    const [dismissal] = store.listDismissals('acme/api', 412)
    assert.equal(dismissal?.reason, 'the last row is a footer by design')
    assert.equal(dismissal?.title, 'The loop skips the last row')
    assert.equal(dismissal?.dismissedAt, T0)
    assert.equal(dismissal?.revokedAt, null)

    const log = store.listEvents(10).filter((e) => e.kind === 'finding_dismissed')
    assert.deepEqual(
      log.map((e) => [e.repo, e.number, e.detail]),
      [['acme/api', 412, FINDING_DISMISSED_LOG('F1')]],
    )
    assert.ok(!log[0]?.detail.includes('loop'), 'the log line holds no text of the finding')
    assert.equal(githubCalls, 0)
    assert.equal(tokenReads, 0)
  })

  it('the findings list then shows it as dismissed, with the reason, and one fewer holding', async () => {
    seedPull()
    await run('dismiss-finding', 'acme/api#412', 'f1', '--reason', 'by design')
    const { out } = await run('findings', 'acme/api#412')
    assert.match(out, /1 of 2 findings hold the approval/)
    assert.match(
      out,
      /F1 {2}major {2}src\/a\.ts {2}The loop skips the last row\n {6}dismissed by you 2026-12-09 \d\d:\d\d: by design/,
    )
  })

  it('refuses without a reason, with a blank one, with a flag in the wrong place, and writes nothing', async () => {
    seedPull()
    for (const argv of [
      ['dismiss-finding', 'acme/api#412', 'F1'],
      ['dismiss-finding', 'acme/api#412', 'F1', '--reason'],
      ['dismiss-finding', 'acme/api#412', 'F1', 'because'],
      ['dismiss-finding', 'acme/api#412', '--reason', 'x', 'F1'],
      ['dismiss-finding', 'acme/api#412', 'F1', '--reason', 'x', 'y'],
    ]) {
      const { code, err } = await run(...argv)
      assert.equal(code, 2, argv.join(' '))
      assert.match(err, /^prowlet: usage: prowlet dismiss-finding /)
    }
    for (const blank of ['', '   ', '\n\t']) {
      const { code, err } = await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', blank)
      assert.equal(code, 2)
      assert.match(err, /a reason is needed/)
    }
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    assert.deepEqual(
      store.listEvents(10).filter((e) => e.kind === 'finding_dismissed'),
      [],
    )
  })

  it('refuses an id the pull request does not have, a pull request with no record, and a malformed id', async () => {
    seedPull()
    const unknown = await run('dismiss-finding', 'acme/api#412', 'F9', '--reason', 'x')
    assert.equal(unknown.code, 1)
    assert.equal(
      unknown.err,
      'prowlet: acme/api#412 has no finding F9; `prowlet findings acme/api#412` lists them\n',
    )
    const malformed = await run('dismiss-finding', 'acme/api#412', 'banana', '--reason', 'x')
    assert.equal(malformed.code, 1)
    const noRecord = await run('dismiss-finding', 'acme/api#999', 'F1', '--reason', 'x')
    assert.equal(noRecord.code, 1)
    assert.match(noRecord.err, /has no review record on this Mac/)
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
  })

  it('an id belongs to its own pull request: F2 of one is not a finding of another with fewer', async () => {
    seedPull()
    enqueue(413)
    store.saveReviewRecord(record({ jobId: 2, number: 413, findings: [kept({ id: 'g1' })] }))
    const refused = await run('dismiss-finding', 'acme/api#413', 'F2', '--reason', 'x')
    assert.equal(refused.code, 1)
    assert.match(refused.err, /acme\/api#413 has no finding F2/)
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    assert.deepEqual(store.listDismissals('acme/api', 413), [])
  })

  it('a dismissal on one pull request does not touch another that has the same finding', async () => {
    seedPull()
    enqueue(413)
    store.saveReviewRecord(record({ jobId: 2, number: 413 }))
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    const other = await run('findings', 'acme/api#413')
    assert.match(other.out, /2 of 2 findings hold the approval/)
    assert.deepEqual(store.listDismissals('acme/api', 413), [])
  })

  it('cleans the reason (one line, no control characters, a secret and a home path replaced) and caps it', async () => {
    seedPull()
    const long = 'x'.repeat(REASON_MAX * 3)
    await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      `line one\nline two\u0007\u202e ${FAKE_TOKEN} at /Users/someone/work ${long}`,
    )
    const stored = store.listDismissals('acme/api', 412)[0]?.reason ?? ''
    assert.ok(![...stored].some((ch) => ['\n', '\u0007', '\u202e'].includes(ch)), 'one clean line')
    assert.ok(!stored.includes(FAKE_TOKEN), 'the secret is gone')
    assert.ok(!stored.includes('/Users/someone'), 'the home path is gone')
    assert.ok([...stored].length <= REASON_MAX, `kept ${[...stored].length} characters`)
    assert.ok(stored.startsWith('line one line two'))
  })

  it('a second dismissal of the same finding changes nothing and queues nothing', async () => {
    seedPull()
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'first')
    const again = await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'second')
    assert.equal(again.code, 0)
    assert.equal(
      again.out,
      'F1 (The loop skips the last row) of acme/api#412 is already dismissed; nothing changed\n',
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    assert.equal(store.listDismissals('acme/api', 412)[0]?.reason, 'first')
  })

  it('a security finding or a blocker can be dismissed too', async () => {
    enqueue(412)
    store.saveReviewRecord(
      record({
        findings: [
          kept({
            id: 's1',
            severity: 'blocker',
            lens: 'security',
            text: 'A key is committed\nIt is in the diff.',
          }),
        ],
      }),
    )
    const { code, out } = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'a test key',
    )
    assert.equal(code, 0)
    assert.match(out, /^dismissed F1 \(A key is committed\) of acme\/api#412/)
  })

  it('says the review could not be queued when the repository is not on the allow-list, and still records the dismissal', async () => {
    seedPull()
    const out: string[] = []
    const err: string[] = []
    const code = await main(
      ['dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design'],
      { out: (t) => out.push(t), err: (t) => err.push(t) },
      ports('[github]\naccount = "octo-owner"\n[repos."acme/web"]\n'),
      { version: '0' },
    )
    assert.equal(code, 0)
    assert.match(
      out.join(''),
      /no review could be queued \(.*not on the allow-list.*\); ask for one with `prowlet review acme\/api#412`/,
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })
})

describe('prowlet undismiss-finding', () => {
  it('undoes a dismissal: the finding holds again, the row is kept with revoked_at, one log line', async () => {
    seedPull()
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    const undone = await run('undismiss-finding', 'acme/api#412', 'F1')
    assert.equal(undone.code, 0)
    assert.match(
      undone.out,
      /^undid the dismissal of F1 \(The loop skips the last row\) of acme\/api#412: the next review of it holds the approval on it again/,
    )
    const [row] = store.listDismissals('acme/api', 412)
    assert.equal(row?.revokedAt, T0)
    assert.match((await run('findings', 'acme/api#412')).out, /2 of 2 findings hold the approval/)
    assert.deepEqual(
      store
        .listEvents(10)
        .filter((e) => e.kind === 'finding_undismissed')
        .map((e) => e.detail),
      [FINDING_UNDISMISSED_LOG('F1')],
    )
  })

  it('refuses a finding that is not dismissed, an unknown id, a pull request with no record, and wrong arguments', async () => {
    seedPull()
    const notDismissed = await run('undismiss-finding', 'acme/api#412', 'F1')
    assert.equal(notDismissed.code, 1)
    assert.equal(
      notDismissed.err,
      'prowlet: F1 (The loop skips the last row) of acme/api#412 is not dismissed\n',
    )
    assert.equal((await run('undismiss-finding', 'acme/api#412', 'F7')).code, 1)
    assert.equal((await run('undismiss-finding', 'acme/api#999', 'F1')).code, 1)
    for (const argv of [
      ['undismiss-finding'],
      ['undismiss-finding', 'acme/api#412'],
      ['undismiss-finding', 'acme/api#412', 'F1', 'x'],
    ]) {
      assert.equal((await run(...argv)).code, 2, argv.join(' '))
    }
  })

  it('a dismissal on another pull request is not undone from this one', async () => {
    seedPull()
    enqueue(413)
    store.saveReviewRecord(record({ jobId: 2, number: 413 }))
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    const refused = await run('undismiss-finding', 'acme/api#413', 'F1')
    assert.equal(refused.code, 1)
    assert.equal(store.listDismissals('acme/api', 412)[0]?.revokedAt, null)
  })

  it('a dismissal the newest review no longer shows is listed as D1 and can be undone by that id', async () => {
    seedPull()
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    store.saveReviewRecord(
      record({
        jobId: 3,
        createdAt: T0 + 1000,
        findings: [kept({ id: 'z', file: 'src/c.ts', text: 'Another\nproblem.' })],
      }),
    )
    const list = (await run('findings', 'acme/api#412')).out
    assert.match(list, /F1 {2}major {2}src\/c\.ts {2}Another/)
    assert.match(
      list,
      /dismissed, and not in the newest review:\n {2}D1 {2}The loop skips the last row\n {6}dismissed by you/,
    )
    const undone = await run('undismiss-finding', 'acme/api#412', 'd1')
    assert.equal(undone.code, 0)
    assert.equal(store.listDismissals('acme/api', 412)[0]?.revokedAt, T0)
  })
})

describe('the window actions run the same commands', () => {
  it('dismissFinding and undismissFinding answer with the command’s own sentence', async () => {
    seedPull()
    const actions = windowActions({
      args: [],
      io: { out: () => undefined, err: () => undefined },
      ports: ports(),
    })
    const seen = { head: HEAD, ref: refOf('src/a.ts|correctness|the loop skips the last row') }
    const dismissed = await actions.dismissFinding('acme/api', 412, 'F1', 'by design', seen)
    assert.equal(dismissed.exit, 0)
    assert.match(
      dismissed.message,
      /^dismissed F1 \(The loop skips the last row\) of acme\/api#412 on this Mac only/,
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    const refused = await actions.dismissFinding('acme/api', 412, 'F9', 'x', seen)
    assert.equal(refused.exit, 1)
    assert.match(refused.message, /has no finding F9/)
    const undone = await actions.undismissFinding('acme/api', 412, 'F1', seen)
    assert.equal(undone.exit, 0)
    assert.equal(store.listDismissals('acme/api', 412)[0]?.revokedAt, T0)
  })
})

const REF_A = refOf('src/a.ts|correctness|the loop skips the last row')

describe('a finding action is bound to what the owner was looking at', () => {
  it("echoes the dismissed finding's title and runs when the head and the finding are the ones the owner saw", async () => {
    seedPull()
    const { code, out } = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'by design',
      '--head',
      HEAD,
      '--ref',
      REF_A,
    )
    assert.equal(code, 0)
    assert.match(out, /^dismissed F1 \(The loop skips the last row\) of acme\/api#412/)
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })

  it('refuses when the newest record is at another head than the one the owner looked at, and writes nothing', async () => {
    seedPull()
    const { code, err } = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'by design',
      '--head',
      'b'.repeat(40),
      '--ref',
      REF_A,
    )
    assert.equal(code, 1)
    assert.equal(
      err,
      'prowlet: the findings of acme/api#412 changed since you looked; run `prowlet findings acme/api#412` again\n',
    )
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    assert.deepEqual(
      store.listJobs().filter((j) => j.promoted),
      [],
    )
  })

  it('refuses when F1 is another finding now: the same position, a different fingerprint', async () => {
    seedPull()
    const { code, err } = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'by design',
      '--head',
      HEAD,
      '--ref',
      refOf('src/z.ts|correctness|something else'),
    )
    assert.equal(code, 1)
    assert.match(err, /changed since you looked; run `prowlet findings acme\/api#412` again/)
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
  })

  it('an undo is bound the same way', async () => {
    seedPull()
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    const stale = await run(
      'undismiss-finding',
      'acme/api#412',
      'F1',
      '--head',
      'b'.repeat(40),
      '--ref',
      REF_A,
    )
    assert.equal(stale.code, 1)
    assert.match(stale.err, /changed since you looked/)
    assert.equal(store.listDismissals('acme/api', 412)[0]?.revokedAt, null)
    const fresh = await run(
      'undismiss-finding',
      'acme/api#412',
      'F1',
      '--head',
      HEAD,
      '--ref',
      REF_A,
    )
    assert.equal(fresh.code, 0)
    assert.match(fresh.out, /^undid the dismissal of F1 \(The loop skips the last row\)/)
  })

  it('a flag given twice, or one that is not known, is the usage line', async () => {
    seedPull()
    for (const argv of [
      ['dismiss-finding', 'acme/api#412', 'F1', '--reason', 'x', '--head', HEAD, '--head', HEAD],
      ['dismiss-finding', 'acme/api#412', 'F1', '--reason', 'x', '--force', '1'],
      ['undismiss-finding', 'acme/api#412', 'F1', '--reason', 'x'],
    ]) {
      const { code, err } = await run(...argv)
      assert.equal(code, 2, argv.join(' '))
      assert.match(err, /^prowlet: usage: prowlet (dismiss|undismiss)-finding /)
    }
  })
})

describe('a dismissal and the severity it was made at', () => {
  it('stores the severity, the security flag and the head of the finding dismissed', async () => {
    enqueue(412)
    store.saveReviewRecord(
      record({
        findings: [
          kept({
            id: 's1',
            severity: 'minor',
            lens: 'security',
            text: 'A weak check\nIt is loose.',
          }),
        ],
      }),
    )
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    const [row] = store.listDismissals('acme/api', 412)
    assert.equal(row?.severity, 'minor')
    assert.equal(row?.security, true)
    assert.equal(row?.headSha, HEAD)
  })

  it('a dismissal that no longer reaches its finding (now rated higher) is listed as holding, and a new dismissal replaces it', async () => {
    seedPull()
    store.dismissFinding({
      repo: 'acme/api',
      number: 412,
      fingerprint: 'src/a.ts|correctness|the loop skips the last row',
      title: 'The loop skips the last row',
      reason: 'it was minor',
      severity: 'minor',
      security: false,
      headSha: HEAD,
      now: T0 - 1000,
    })
    const list = await run('findings', 'acme/api#412')
    assert.match(list.out, /2 of 2 findings hold the approval/)
    assert.match(list.out, /F1 {2}major/)
    const again = await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'still fine')
    assert.equal(again.code, 0)
    assert.match(again.out, /^dismissed F1/)
    const rows = store.listDismissals('acme/api', 412)
    assert.equal(rows.length, 2, 'the old row is kept')
    assert.equal(rows.filter((r) => r.revokedAt === null).length, 1)
    assert.equal(rows.find((r) => r.revokedAt === null)?.severity, 'major')
  })
})

describe('dismissing an id of a dismissal the newest review no longer shows', () => {
  it('says what a D id is and how to undo it, and writes nothing', async () => {
    seedPull()
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', 'by design')
    store.saveReviewRecord(
      record({
        jobId: 3,
        createdAt: T0 + 1000,
        findings: [kept({ id: 'z', file: 'src/c.ts', text: 'Another\nproblem.' })],
      }),
    )
    const { code, err } = await run('dismiss-finding', 'acme/api#412', 'D1', '--reason', 'x')
    assert.equal(code, 1)
    assert.equal(
      err,
      'prowlet: D1 is a dismissal the newest review no longer shows; undo it with `prowlet undismiss-finding acme/api#412 D1`\n',
    )
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
  })
})

describe("a dismissal asks for a review as the owner's ask", () => {
  it('on a pull request nothing is queued for, it queues the review, promoted, with a requested event', async () => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: true,
        checkedAt: T0 - 60_000,
        fingerprint: null,
        detail: null,
      },
      { ...job(412), state: 'backlog' },
    )
    store.saveReviewRecord(record())
    const { code, out } = await run(
      'dismiss-finding',
      'acme/api#412',
      'F1',
      '--reason',
      'by design',
    )
    assert.equal(code, 0)
    assert.match(out, /asking for a review of it: queued acme\/api#412/)
    const queued = store.listJobs().filter((j) => j.repo === 'acme/api' && j.number === 412)
    assert.equal(queued[0]?.state, 'queued')
    assert.equal(queued[0]?.promoted, true)
    assert.equal(store.listEvents(10).filter((e) => e.kind === 'requested').length, 1)
  })
})

describe('the reason is redacted before it is cut', () => {
  it('a secret that straddles the cap is still replaced', async () => {
    seedPull()
    const padding = 'x'.repeat(REASON_MAX - 10)
    await run('dismiss-finding', 'acme/api#412', 'F1', '--reason', `${padding} ${FAKE_TOKEN} after`)
    const stored = store.listDismissals('acme/api', 412)[0]?.reason ?? ''
    assert.ok(!stored.includes('ghp_'), 'no part of the token is kept')
    assert.ok(!stored.includes('0123456789abcdef'), 'no part of the token is kept')
    assert.ok([...stored].length <= REASON_MAX)
  })
})
