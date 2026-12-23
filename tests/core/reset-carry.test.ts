// `prowlet reset`: what is carried into the fresh history (the owner's switches, the approvals PRowlet posted that still
// stand, the repository pins), the databases it cannot read, the service when a stop or a rollback fails, and the
// real file lock.

import { DEFAULT_REQUEST_LEVELS } from '../../src/core/changeRequest.js'
import assert from 'node:assert/strict'
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { unrecordedSummary } from '../../src/core/command-turn.js'
import { markerFor } from '../../src/core/marker.js'
import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { formatLock } from '../../src/core/lockfile.js'
import type { PostSettings } from '../../src/core/watch-scope.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { MoveAsideError, CarryError } from '../../src/ports/history.js'
import { fileLock } from '../../src/ports/lockfile.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS } from '../../src/ports/watch-store.js'
import { clearState } from '../approvalFixtures.js'
import { fakeWriter } from '../fakeWriter.js'
import { FakeGithub, json } from '../fake-github.js'
import { fixedClock } from '../fakes.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'
import { at, folder, freshState, machine, names, plistOf, seedFolder } from '../resetRig.js'
import { PLIST, UNIT, ran, rig } from '../setup-rig.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const OLD = sha(0xa1)
const NEW = sha(0xee)
const REPO = 'acme/api'
const SETTINGS: PostSettings = {
  publish: 'post',
  approve: true,
  acceptStaleApproval: false,
  holdForOthers: true,
  approveRequiresFullRead: true,
  loweredHoldsApproval: false,
  noteAsideHoldsApproval: true,
  refutedHoldsApproval: 'lens',
  approvalMode: 'balanced',
  requestChanges: false,
  requestLevels: DEFAULT_REQUEST_LEVELS,
  skipLabels: ['no-ai-review'],
  skipAuthors: [],
}

/** PRowlet approved pull request `n` at OLD: a job made, claimed and finished with an approved outcome (and its log row). */
function approve(store: WatchStore, n: number, settled = false): number {
  const job: NewJob = {
    repo: REPO,
    number: n,
    headSha: OLD,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: `pull ${n}`,
    author: 'sam-author',
    via: 'user',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: REPO,
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    job,
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  store.finish(claimed.id, 'done', T0 - 40_000, 0, false, undefined, {
    kind: 'approved',
    reviewId: 4000 + n,
    postedHead: OLD,
    repositoryId: '5001',
  })
  store.logApproval(REPO, n, OLD, T0 - 40_000)
  store.noteHeadSeen(REPO, n, OLD, T0 - 40_000)
  if (settled) store.markApprovalSettled(claimed.id, T0 - 30_000)
  return claimed.id
}

const approvedReview = (n: number) => ({
  id: 4000 + n,
  state: 'APPROVED',
  user: { login: OWNER },
  body: `Approved by PRowlet: no blocking findings.\n\n${markerFor(OLD)}`,
})

/** The head-move pass over the fresh database, with every pull request's head moved to NEW. */
async function movedHeads(store: WatchStore, pulls: number[]) {
  const gh = new FakeGithub()
  const w = fakeWriter()
  gh.on('/repos/acme/api/pulls/', (p) => {
    const n = Number(p.split('/')[5])
    if (p.includes('/reviews')) return json(200, [approvedReview(n)])
    return json(200, pullJson({ number: n, head: NEW, users: [OWNER] }))
  })
  const deps: HeadMovePassDeps = {
    http: gh,
    store,
    clock: fixedClock(T0),
    dry: false,
    account: OWNER,
    limits: NO_LIMITS,
    memory: { unread: '', dry: '', wait: '' },
    approval: {
      writer: () => w.writer,
      readState: () => Promise.resolve(clearState(OLD)),
      readSettings: () => Promise.resolve(SETTINGS),
      readNoteIds: () => Promise.resolve(new Set<string>()),
      sleep: () => Promise.resolve(),
    },
  }
  const report = await headMovePass(deps)
  return { report, gh, w, pulls }
}

const OWNER_LOGIN = { login: OWNER }

describe('the owner’s switches are carried over', () => {
  it('approvals off stays off, and the output says so', async () => {
    await seedFolder({ approvalsOff: true })
    const m = await machine()
    const { code, out } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0)
    const store = await freshState()
    assert.equal(store.getState().approvalsOff, true)
    assert.equal(store.getState().paused, false)
    store.close()
    assert.ok(out.includes('approving  off, as before'), out)
  })

  it('requesting changes off stays off, and the output says so; on leaves it alone and prints no line', async () => {
    await seedFolder({ requestChangesOff: true })
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.getState().requestChangesOff, true)
    assert.equal(store.getState().approvalsOff, false, 'the other switch is its own')
    store.close()
    assert.ok(out.includes('requesting changes is off, as before'), out)
  })

  it('requesting changes on is carried as on, with no line', async () => {
    await seedFolder()
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.getState().requestChangesOff, false)
    store.close()
    assert.ok(!out.includes('requesting changes is off'), out)
  })

  it('approvals on leaves the switch alone and prints no approving line', async () => {
    await seedFolder()
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.getState().approvalsOff, false)
    store.close()
    assert.ok(!out.includes('approving'), out)
    assert.ok(out.includes("none of PRowlet's approvals was standing"), out)
  })

  it('a pause PRowlet made itself for the usage limit stays that kind of pause, with its limit', async () => {
    await seedFolder({
      paused: { at: 77 },
      pausedFor: 'usage-limit',
      write: (s) =>
        s.patchState({
          usageLimit: {
            kind: 'reset',
            at: 5,
            resetAt: 99,
            relimits: 1,
            failedChecks: 0,
            cleared: false,
          } as never,
        }),
    })
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.getState().paused, true)
    assert.equal(store.getState().pausedFor, 'usage-limit')
    assert.equal(store.getState().pausedAt, 77)
    assert.notEqual(store.getState().usageLimit, null)
    store.close()
    assert.ok(out.includes('paused by a usage limit, as before'), out)
  })

  it('keeps the repository pins, which are trust anchors and not history', async () => {
    await seedFolder({ write: (s) => s.pinRepository(REPO, '5001', 123) })
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.getPin(REPO), '5001')
    store.close()
  })
})

describe('the approvals that still stand keep being watched', () => {
  const seed = {
    plain: true,
    write: (s: WatchStore) => {
      s.patchState(OWNER_LOGIN)
      s.pinRepository(REPO, '5001', T0)
      approve(s, 1)
      approve(s, 2)
      approve(s, 3, true)
    },
  }

  it('two standing approvals are copied and withdrawn on a new commit; the settled one is not', async () => {
    await seedFolder(seed)
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('approvals  kept watching 2 approvals PRowlet posted'), out)
    const store = await freshState()
    assert.deepEqual(
      store
        .listJobs()
        .map((j) => j.number)
        .sort(),
      [1, 2],
      'only the standing approvals’ rows came across',
    )
    const { report, w, gh } = await movedHeads(store, [1, 2, 3])
    assert.equal(report.withdrawn, 2)
    assert.deepEqual(
      w
        .dismissed()
        .map((d) => [d.number, d.reviewId])
        .sort(),
      [
        [1, 4001],
        [2, 4002],
      ],
    )
    assert.deepEqual(gh.paths('/repos/acme/api/pulls/3'), [], 'the settled approval is not read')
    store.close()
  })

  it('does the same before the reset: the withdrawals match (control)', async () => {
    await seedFolder(seed)
    const old = await freshState() // the old database, read before any reset
    const { report } = await movedHeads(old, [1, 2, 3])
    assert.equal(report.withdrawn, 2)
    old.close()
  })

  it('a job made after the reset gets an id above every copied one', async () => {
    await seedFolder(seed)
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const store = await freshState()
    const copied = Math.max(...store.listJobs().map((j) => j.id))
    store.saveCheck(
      {
        repo: REPO,
        number: 9,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      },
      {
        repo: REPO,
        number: 9,
        headSha: OLD,
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 'new',
        author: 'a',
        via: 'user',
        state: 'queued',
        source: 'notification',
      },
    )
    assert.ok(store.listJobs().every((j) => j.number !== 9 || j.id > copied))
    assert.ok(store.listJobs().some((j) => j.number === 9))
    store.close()
  })

  it('a copied approval is an approved, unsettled outcome in the fresh history', async () => {
    await seedFolder(seed)
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.listOutcomes(REPO, 1).length, 1)
    assert.equal(store.listOutcomes(REPO, 1)[0]?.kind, 'approved')
    assert.equal(store.listOutcomes(REPO, 1)[0]?.approvalSettled, false)
    store.close()
  })

  it('an approval that cannot be copied whole refuses, names the pull request and moves nothing', async () => {
    await seedFolder(seed)
    const m = await machine({
      history: (real) => ({
        ...real,
        carryOver: () => Promise.reject(new CarryError('EIO', 'acme/api#2')),
      }),
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('the approval on acme/api#2'), err)
    assert.ok(err.includes('the old history was put back and nothing changed'), err)
    assert.ok(err.includes('The background service is running again'), err)
    const store = await freshState()
    assert.equal(store.listJobs().length, 3, 'the old database is back, whole')
    store.close()
    assert.deepEqual(await names(), [
      'backups',
      'clones',
      'config.toml',
      'config.toml.bak',
      'prowlet.log',
      'state.db',
      'window-token',
    ])
  })
})

/** PRowlet requested changes on pull request `n` at OLD: a finished job with a posted outcome and a ledger row (standing, or settled). */
function requested(store: WatchStore, n: number, settled = false): number {
  const job: NewJob = {
    repo: REPO,
    number: n,
    headSha: OLD,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: `pull ${n}`,
    author: 'sam-author',
    via: 'user',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: REPO,
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    job,
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  store.finish(claimed.id, 'done', T0 - 40_000, 0, false, undefined, {
    kind: 'posted',
    reviewId: 8000 + n,
    postedHead: OLD,
    repositoryId: '5001',
  })
  store.noteHeadSeen(REPO, n, OLD, T0 - 40_000)
  assert.equal(
    store.logChangeRequest({
      jobId: claimed.id,
      repo: REPO,
      number: n,
      headSha: OLD,
      repositoryId: '5001',
      now: T0 - 40_000,
    }),
    'logged',
  )
  store.recordChangeRequest(claimed.id, 8000 + n, T0 - 40_000)
  if (settled) store.settleChangeRequest(claimed.id, 'fixed', T0 - 30_000)
  return claimed.id
}

describe('the requests for changes that still stand keep being watched', () => {
  const seedRequests = {
    plain: true,
    write: (s: WatchStore) => {
      s.patchState(OWNER_LOGIN)
      s.pinRepository(REPO, '5001', T0)
      approve(s, 1)
      requested(s, 4)
      requested(s, 5, true)
    },
  }

  it('a standing request is copied with its job and head record, a settled one is not, and the output counts them apart from approvals', async () => {
    await seedFolder(seedRequests)
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('approvals  kept watching 1 approval PRowlet posted'), out)
    assert.ok(out.includes('requests   kept watching 1 request for changes PRowlet made'), out)
    const store = await freshState()
    assert.deepEqual(
      store
        .listJobs()
        .map((j) => j.number)
        .sort(),
      [1, 4],
      'the standing approval’s and the standing request’s jobs came across; the settled request’s did not',
    )
    const row = store.liveChangeRequest(REPO, 4)
    assert.deepEqual([row?.state, row?.reviewId, row?.headSha], ['standing', 8004, OLD])
    assert.equal(store.liveChangeRequest(REPO, 5), null)
    assert.equal(store.headSeenAt(REPO, 4, OLD), T0 - 40_000, 'its head record came with it')
    assert.deepEqual(
      store.listStandingChangeRequests().map((r) => r.number),
      [4],
    )
    store.close()
  })

  it('a request the owner dismissed by hand keeps its block across the reset, and the pull request is not watched for it', async () => {
    await seedFolder({
      plain: true,
      write: (s: WatchStore) => {
        s.patchState(OWNER_LOGIN)
        s.pinRepository(REPO, '5001', T0)
        const dismissed = requested(s, 7)
        assert.equal(s.settleChangeRequest(dismissed, 'already_dismissed', T0 - 20_000), true)
        assert.equal(s.hasOwnerDismissedRequest(REPO, 7), true)
        const own = requested(s, 8)
        s.markOwnDismissal(own)
        assert.equal(s.settleChangeRequest(own, 'already_dismissed', T0 - 20_000), true)
        assert.equal(s.hasOwnerDismissedRequest(REPO, 8), false)
      },
    })
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    const store = await freshState()
    assert.equal(store.hasOwnerDismissedRequest(REPO, 7), true)
    assert.equal(
      store.hasOwnerDismissedRequest(REPO, 8),
      false,
      'PRowlet’s own dismissal is not the owner’s',
    )
    assert.equal(store.liveChangeRequest(REPO, 7), null)
    assert.deepEqual(store.listStandingChangeRequests(), [])
    store.close()
  })

  it('a job with a settled row and a fresh live row carries only the live one', async () => {
    await seedFolder({
      plain: true,
      write: (s: WatchStore) => {
        s.patchState(OWNER_LOGIN)
        s.pinRepository(REPO, '5001', T0)
        const id = requested(s, 6, true)
        assert.equal(
          s.logChangeRequest({
            jobId: id,
            repo: REPO,
            number: 6,
            headSha: OLD,
            repositoryId: '5001',
            now: T0 - 20_000,
          }),
          'logged',
        )
        s.recordChangeRequest(id, 9006, T0 - 20_000)
      },
    })
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    const store = await freshState()
    const row = store.liveChangeRequest(REPO, 6)
    assert.deepEqual([row?.state, row?.reviewId], ['standing', 9006])
    assert.deepEqual(store.changeRequestIds(REPO, 6), [9006], 'the settled row stayed behind')
    store.close()
  })

  it('the request’s review record and the live dismissals of its pull request come with it, and no other pull request’s', async () => {
    const KEY = 'src/a.ts|correctness|the old problem'
    const kept = {
      id: 'F1',
      severity: 'blocker' as const,
      category: 'correctness',
      file: 'src/a.ts',
      line: 3,
      endLine: null,
      text: 'The old problem\nbody',
      kept: true,
      lens: 'correctness',
      verdict: 'confirmed',
    }
    const record = (jobId: number, number: number) => ({
      jobId,
      repo: REPO,
      number,
      headSha: OLD,
      baseSha: sha(0xb1),
      gate: 'REVISE' as const,
      reasons: [],
      findingsText: '',
      findings: [kept],
      draftText: null,
      coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
      lenses: [],
      postedKind: 'comment' as const,
      reviewId: 8000 + number,
      model: null,
      costUsd: null,
      costPartial: false,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      createdAt: T0 - 35_000,
    })
    const dismissal = (number: number) => ({
      repo: REPO,
      number,
      fingerprint: KEY,
      title: 'The old problem',
      reason: 'fine',
      severity: 'blocker' as const,
      security: false,
      headSha: OLD,
      now: T0 - 20_000,
    })
    await seedFolder({
      plain: true,
      write: (s2: WatchStore) => {
        s2.patchState(OWNER_LOGIN)
        s2.pinRepository(REPO, '5001', T0)
        s2.saveReviewRecord(record(requested(s2, 4), 4))
        s2.dismissFinding(dismissal(4))
        s2.dismissFinding(dismissal(9))
        // a pull request carried for its standing approval alone: its dismissal has no request to serve
        approve(s2, 1)
        s2.dismissFinding(dismissal(1))
        s2.revokeDismissal(REPO, 4, KEY, T0 - 10_000)
        s2.dismissFinding({ ...dismissal(4), fingerprint: 'src/b.ts|correctness|other' })
        // a record of a settled request's job is not carried
        s2.saveReviewRecord(record(requested(s2, 5, true), 5))
      },
    })
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    const store = await freshState()
    assert.deepEqual(
      store.listReviewRecords(REPO, 4).map((r) => r.findings.length),
      [1],
      'the request job’s record',
    )
    assert.deepEqual(store.listReviewRecords(REPO, 5), [])
    assert.deepEqual(
      store.listDismissals(REPO, 4).map((d) => [d.fingerprint, d.revokedAt]),
      [['src/b.ts|correctness|other', null]],
      'only the live dismissals of that pull request: the revoked one is left behind',
    )
    assert.deepEqual(store.listDismissals(REPO, 9), [])
    assert.deepEqual(
      store.listDismissals(REPO, 1),
      [],
      'a pull request with a standing approval but no live request carries no dismissals',
    )
    store.close()
  })

  it('a request alone makes no approval count: only requests stand', async () => {
    await seedFolder({
      plain: true,
      write: (s: WatchStore) => {
        s.patchState(OWNER_LOGIN)
        s.pinRepository(REPO, '5001', T0)
        requested(s, 4)
      },
    })
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    assert.ok(out.includes("none of PRowlet's approvals was standing"), out)
    assert.ok(out.includes('requests   kept watching 1 request for changes'), out)
  })

  it('no request standing prints no request line', async () => {
    await seedFolder({
      plain: true,
      write: (s: WatchStore) => {
        s.patchState(OWNER_LOGIN)
        s.pinRepository(REPO, '5001', T0)
        approve(s, 1)
        requested(s, 5, true)
      },
    })
    const m = await machine()
    const { out } = await m.prowlet('reset', '--yes')
    assert.ok(!out.includes('request for changes PRowlet made'), out)
  })

  it('the pass over the fresh history still takes the carried request back when its pull request closes', async () => {
    await seedFolder(seedRequests)
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const store = await freshState()
    const gh = new FakeGithub()
    const w = fakeWriter()
    gh.on('/repos/acme/api/pulls/', (p) => {
      const n = Number(p.split('/')[5])
      if (p.includes('/reviews')) {
        return json(200, [
          {
            id: 8000 + n,
            state: 'CHANGES_REQUESTED',
            user: { login: OWNER },
            body: `PRowlet, an automated reviewer working for @${OWNER} found 1 problem it double-checked and requests changes.\n\n${markerFor(OLD)}`,
          },
        ])
      }
      return json(200, pullJson({ number: n, head: OLD, state: 'closed', users: [OWNER] }))
    })
    const report = await headMovePass({
      http: gh,
      store,
      clock: fixedClock(T0),
      dry: false,
      account: OWNER,
      limits: NO_LIMITS,
      approval: {
        writer: () => w.writer,
        readState: () => Promise.resolve(clearState(OLD)),
        readSettings: () => Promise.resolve({ ...SETTINGS, requestChanges: true }),
        readNoteIds: () => Promise.resolve(new Set<string>()),
        sleep: () => Promise.resolve(),
      },
    })
    assert.equal(report.cleared, 1)
    assert.deepEqual(
      w.dismissed().map((d) => [d.number, d.reviewId]),
      [[4, 8004]],
    )
    store.close()
  })
})

describe('a database that cannot be read does not block a reset', () => {
  const cases: [string, 'corrupt' | 'empty' | 'newer', () => Promise<void>][] = [
    ['corrupt', 'corrupt', () => writeFile(at('state.db'), 'this is not a database')],
    ['zero-byte', 'empty', () => writeFile(at('state.db'), '')],
    [
      'from a newer PRowlet',
      'newer',
      async () => {
        const sqlite = await loadSqlite()
        const db = new sqlite.DatabaseSync(at('state.db'))
        db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
        db.close()
      },
    ],
  ]
  for (const [label, why, make] of cases) {
    it(`${label}: moved aside, a fresh paused history with approvals off, and the output says what it could not read`, async () => {
      await seedFolder()
      await make()
      const before = await readFile(at('state.db'))
      const m = await machine()
      const { code, out, err } = await m.prowlet('reset', '--yes')
      assert.equal(code, 0, err)
      assert.ok(out.includes(`could not be read (${why})`), out)
      assert.ok(
        out.includes(
          'no approval or request for changes of PRowlet’s is being watched'.replace('’', "'"),
        ),
        out,
      )
      assert.ok(out.includes('backups/reset-'), out)
      const store = await freshState()
      assert.equal(store.getState().paused, true)
      assert.equal(store.getState().approvalsOff, true)
      assert.equal(
        store.getState().requestChangesOff,
        true,
        'a history that cannot be read never requests',
      )
      assert.deepEqual(store.listJobs(), [])
      store.close()
      assert.deepEqual(await readFile(at('backups/reset-20261125-210000/state.db')), before)
    })
  }
})

describe('the service when a stop fails after it was issued', () => {
  const live = async () => ({ files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 })
  const BOOTOUT = 'launchctl bootout gui/501/dev.prowlet.service'

  it('macOS: a stop that times out but took effect is followed by a start, and nothing moves', async () => {
    await seedFolder()
    const m = await machine({
      rig: await live(),
      answer: (line) => (line === BOOTOUT ? { ...ran(0), timedOut: true } : undefined),
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('the service did not stop in time'), err)
    assert.ok(err.includes('nothing was moved. The background service is running again.'), err)
    assert.ok(m.calls.some((c) => c.startsWith('launchctl bootstrap')))
    assert.ok(!m.events.includes('move'))
    assert.ok((await names()).includes('state.db'))
  })

  it('macOS: a job that macOS still lists after the wait is reported as still stopping, with the command', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: (await live()).files, loaded: true, stopsAfterPrints: 1000 },
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('macOS still lists it'), err)
    assert.ok(err.includes('still stopping and may end up stopped'), err)
    assert.ok(err.includes('prowlet service install'), err)
    assert.ok(!m.events.includes('move'))
  })

  it('macOS: a job that unloads during the second wait is started again', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: (await live()).files, loaded: true, stopsAfterPrints: 70 },
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('The background service is running again'), err)
    assert.ok(m.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('macOS: a start that fails after that says the service is stopped and how to start it', async () => {
    await seedFolder()
    const m = await machine({
      rig: await live(),
      answer: (line) =>
        line === BOOTOUT
          ? { ...ran(0), timedOut: true }
          : line.startsWith('launchctl bootstrap')
            ? ran(1, '', 'no')
            : undefined,
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('The background service is stopped'), err)
    assert.ok(err.includes('`prowlet service install` starts it'), err)
  })

  describe('on Linux', () => {
    const linux = { platform: 'linux', files: { '/run/systemd/system': '' } }
    const unit = async (): Promise<Record<string, string>> => {
      const first = await rig(linux)
      await first.prowlet('service', 'install')
      return { ...linux.files, [UNIT]: first.files.files.get(UNIT)?.text ?? '' }
    }
    const up = async () => ({ ...linux, files: await unit(), loaded: true, servicePid: 900 })

    it('a stop that fails leaves the service running and says so; nothing moves', async () => {
      await seedFolder()
      const m = await machine({
        rig: await up(),
        answer: (line) =>
          line.startsWith('systemctl --user stop') ? ran(1, '', 'busy') : undefined,
      })
      const { code, err } = await m.prowlet('reset', '--yes')
      assert.equal(code, 1)
      assert.ok(err.includes('the service could not be stopped'), err)
      assert.ok(err.includes('The background service is still running.'), err)
      assert.ok(!m.events.includes('move'))
    })

    it('a move that fails puts the history back and starts the service again', async () => {
      await seedFolder()
      const m = await machine({ rig: await up(), failRename: 2 })
      const { code, err } = await m.prowlet('reset', '--yes')
      assert.equal(code, 1)
      assert.ok(err.includes('what was moved was put back and nothing changed'), err)
      assert.deepEqual(m.events, ['stop', 'lock', 'move', 'unlock', 'start'])
    })

    it('a start that fails after the reset says the reset is done, and how to start the service', async () => {
      await seedFolder()
      const m = await machine({
        rig: await up(),
        answer: (line) =>
          line.startsWith('systemctl --user start') ? ran(1, '', 'no') : undefined,
      })
      const { code, out, err } = await m.prowlet('reset', '--yes')
      assert.equal(code, 1)
      assert.ok(out.includes('`prowlet service install` starts it'), out)
      assert.ok(err.includes('the reset is DONE and must not be run again'), err)
      assert.deepEqual(await names(at('backups')), ['reset-20261125-210000'])
    })
  })

  it('a running service from a startup file PRowlet did not write is refused, naming the file', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: 'not prowlet\n' }, loaded: true, servicePid: 900 },
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes(PLIST), err)
    assert.ok(err.includes('PRowlet did not write'), err)
    assert.ok(!m.events.includes('move'))
    assert.ok(!m.calls.some((c) => /bootout/.test(c)))
  })

  it('a stopped service whose process still holds the lock is not called another PRowlet, and no kill is suggested', async () => {
    await seedFolder()
    const m = await machine({
      rig: await live(),
      lock: {
        inspect: () => Promise.resolve({ held: false as const }),
        acquire: () => Promise.resolve({ ok: false as const, heldBy: 900 }),
      },
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('still holds the lock'), err)
    assert.ok(!err.includes('kill'), err)
    assert.ok(!err.includes('another PRowlet'), err)
    assert.ok(
      m.calls.some((c) => c.startsWith('launchctl bootstrap')),
      'the service is started again',
    )
  })
})

describe('a rollback that fails', () => {
  it('leaves the service stopped and says which files are where and how to put them back', async () => {
    await seedFolder({ wal: true })
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
      failRenameFrom: 2,
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('could not be put back whole: state.db is in'), err)
    assert.ok(err.includes(`and the rest is in ${folder}`), err)
    assert.ok(err.includes('by hand'), err)
    assert.ok(err.includes('The background service was not started'), err)
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
    const manifest = await readFile(at('backups/reset-20261125-210000/manifest.txt'), 'utf8')
    assert.match(
      manifest,
      /^prowlet reset was rolled back only in part/,
      'a half-done backup is recognisable',
    )
  })

  it('also when the fresh database fails and the old files cannot be put back', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
      history: (real) => ({
        ...real,
        moveAside: async (stamp) => {
          const moved = await real.moveAside(stamp)
          return { ...moved, undo: () => Promise.resolve(['state.db']) }
        },
        carryOver: () => Promise.reject(new CarryError('EIO', null)),
      }),
      openFreshFails: false,
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('state.db is in'), err)
    assert.ok(err.includes('The background service was not started'), err)
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('a move that dies before the first file says nothing moved', async () => {
    await seedFolder()
    const m = await machine({
      history: (real) => ({
        ...real,
        moveAside: () => Promise.reject(new MoveAsideError('EACCES', [], '/x', 0)),
      }),
    })
    const { err } = await m.prowlet('reset', '--yes')
    assert.ok(err.includes('the backup folder could not be made (EACCES); nothing was moved'), err)
  })
})

describe('the old database is checkpointed before it moves', () => {
  it('a real write-ahead log: the backup’s main file alone holds the rows, and its log is empty', async () => {
    await seedFolder({ wal: true })
    const m = await machine()
    const { code } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0)
    const backup = at('backups/reset-20261125-210000')
    assert.ok(!(await names(backup)).includes('state.db-wal'), 'no log is left to be replayed')
    await copyFile(join(backup, 'state.db'), at('alone.db'))
    const sqlite = await loadSqlite()
    const db = new sqlite.DatabaseSync(at('alone.db'), { readOnly: true })
    const row = db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }
    db.close()
    assert.equal(row.n, 1)
  })

  it('a checkpoint that fails refuses and moves nothing', async () => {
    await seedFolder()
    const m = await machine({
      history: (real) => ({
        ...real,
        readOld: () => Promise.resolve({ kind: 'failed', step: 'checkpoint', code: 'BUSY' }),
      }),
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('could not be checkpointed (BUSY), so nothing was moved'), err)
    assert.ok(!m.events.includes('move'))
    assert.ok(err.includes('The background service is running again'), err)
    assert.ok(!out.includes('Moving the history aside'), out)
  })

  it('the manifest names what moved, and says the move is complete', async () => {
    await seedFolder()
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const text = await readFile(at('backups/reset-20261125-210000/manifest.txt'), 'utf8')
    assert.match(text, /^prowlet reset complete; these files were moved here from /)
    assert.ok(text.includes('state.db\n') && text.includes('prowlet.log\n'), text)
  })
})

describe('links and the backups folder', () => {
  it('a state.db that is a symbolic link is refused, with nothing moved', async () => {
    await seedFolder()
    await copyFile(at('state.db'), at('real.db'))
    await (await import('node:fs/promises')).rm(at('state.db'))
    await symlink(at('real.db'), at('state.db'))
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('is a symbolic link'), err)
    assert.ok(err.includes(at('state.db')), err)
    assert.ok(!(await names()).includes('backups'))
  })

  it('a backups folder that is a symbolic link is refused', async () => {
    await seedFolder()
    await mkdir(at('elsewhere'))
    await symlink(at('elsewhere'), at('backups'))
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('is a symbolic link'), err)
    assert.deepEqual(await readdir(at('elsewhere')), [])
  })

  it('an existing backups folder with loose permissions is made private', async () => {
    await seedFolder()
    await mkdir(at('backups'), { mode: 0o755 })
    const m = await machine()
    assert.equal((await m.prowlet('reset', '--yes')).code, 0)
    assert.equal((await stat(at('backups'))).mode & 0o777, 0o700)
  })
})

describe('the lock, through the real file lock', () => {
  const STARTED = 'Tue Nov 25 10:00:00 2026'
  const table = (rows: Record<number, string>) => ({
    run: (_file: string, args: readonly string[]) => {
      const row = rows[Number(args[1])]
      return Promise.resolve(row === undefined ? ran(1, '') : ran(0, `${row}\n`))
    },
  })

  it('a live PRowlet holding the lock file stops the reset before anything moves', async () => {
    await seedFolder()
    await writeFile(at('prowlet.lock'), formatLock({ pid: 4242, started: STARTED }))
    const m = await machine({
      lock: fileLock({
        path: at('prowlet.lock'),
        processes: table({
          4242: `${STARTED} /usr/local/bin/node`,
          500: `${STARTED} /usr/local/bin/node`,
        }),
        selfPid: 500,
      }),
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('process 4242'), err)
    assert.ok(!m.events.includes('move'))
    assert.ok((await names()).includes('state.db'))
  })

  it('a stale lock is taken and released: no lock file is left behind', async () => {
    await seedFolder()
    await writeFile(at('prowlet.lock'), formatLock({ pid: 4242, started: STARTED }))
    const m = await machine({
      lock: fileLock({
        path: at('prowlet.lock'),
        processes: table({ 500: `${STARTED} /usr/local/bin/node` }),
        selfPid: 500,
      }),
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(!(await names()).includes('prowlet.lock'))
  })
})

/** A review PRowlet started on pull request `n` at OLD, finished with the given outcome fields (or left running). */
function review(
  store: WatchStore,
  n: number,
  finish?: { kind: 'posted' | 'needs_you'; hold?: 'held' | 'unconfirmed' },
): number {
  const job: NewJob = {
    repo: REPO,
    number: n,
    headSha: OLD,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: `pull ${n}`,
    author: 'sam-author',
    via: 'user',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: REPO,
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    job,
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  if (finish !== undefined) {
    store.finish(claimed.id, 'done', T0 - 3_600_000, 0, false, undefined, {
      kind: finish.kind,
      reviewId: finish.kind === 'posted' ? 3000 + n : null,
      postedHead: OLD,
      repositoryId: '5001',
      ...(finish.hold === 'held' ? { holdsApproval: true as const } : {}),
      ...(finish.hold === 'unconfirmed' ? { unconfirmedApproval: true as const } : {}),
    })
  }
  return claimed.id
}

describe('an approval that may already be on GitHub is watched too', () => {
  const base = (s: WatchStore): void => {
    s.patchState(OWNER_LOGIN)
    s.pinRepository(REPO, '5001', T0)
  }
  const afterReset = async (write: (s: WatchStore) => void) => {
    await seedFolder({ plain: true, write: (s) => (base(s), write(s)) })
    const m = await machine()
    const result = await m.prowlet('reset', '--yes')
    assert.equal(result.code, 0, result.err)
    return { m, ...result }
  }
  const withdrawnAfter = async (): Promise<[number, number][]> => {
    const store = await freshState()
    try {
      const { w } = await movedHeads(store, [1])
      return w.dismissed().map((d): [number, number] => [d.number, d.reviewId])
    } finally {
      store.close()
    }
  }

  it('a review that died after its approval record, before its outcome, is settled as the service would and watched', async () => {
    const { out } = await afterReset((s) => {
      review(s, 1)
      s.logApproval(REPO, 1, OLD, T0 - 45_000)
    })
    assert.ok(out.includes('kept watching 1 approval'), out)
    assert.ok(out.includes('checking   acme/api#1: a review that may have approved it'), out)
    assert.deepEqual(await withdrawnAfter(), [[1, 4001]])
  })

  it('a held Comment whose head already has an approval record is watched', async () => {
    const { out } = await afterReset((s) => {
      review(s, 1, { kind: 'posted', hold: 'held' })
      s.logApproval(REPO, 1, OLD, T0 - 45_000)
    })
    assert.ok(out.includes('kept watching 1 approval'), out)
    assert.deepEqual(await withdrawnAfter(), [[1, 4001]])
  })

  it('an approval write PRowlet could not confirm is watched', async () => {
    const { out } = await afterReset((s) => {
      review(s, 1, { kind: 'needs_you', hold: 'unconfirmed' })
      s.logApproval(REPO, 1, OLD, T0 - 3_700_000)
    })
    assert.ok(out.includes('kept watching 1 approval'), out)
    assert.deepEqual(await withdrawnAfter(), [[1, 4001]])
  })

  it('a review that may have approved but cannot be watched is named, and its job and notice come across', async () => {
    await seedFolder({
      plain: true,
      write: (s) => {
        s.patchState(OWNER_LOGIN)
        review(s, 1)
        s.logApproval(REPO, 1, OLD, T0 - 45_000)
      },
    })
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('UNWATCHED  acme/api#1: a review that may have approved commit'), out)
    assert.ok(out.includes('its needs-you notice carries over'), out)
    assert.ok(out.includes('dismiss it on GitHub'), out)
    const store = await freshState()
    try {
      assert.deepEqual(
        store.listJobs().map((j) => [j.number, j.state]),
        [[1, 'failed']],
      )
      const notices = store.listRecent(50)
      assert.deepEqual(
        notices.map((n) => n.kind),
        ['needs_you'],
      )
      assert.equal(notices[0]?.summary, unrecordedSummary(OLD))
      assert.equal(notices[0]?.number, 1)
      assert.equal(store.approvalLogged(REPO, 1, OLD), true, 'a later review finds the record')
    } finally {
      store.close()
    }
  })

  it('a closed job that still carries an earlier outcome, on a pull request with a standing approval, is copied once', async () => {
    await seedFolder({
      plain: true,
      write: (s) => {
        s.patchState(OWNER_LOGIN)
        // the job at OLD had a needs-you outcome, was asked again and died after its approval record
        review(s, 1, { kind: 'needs_you' })
        assert.equal(s.requestReview(REPO, 1, T0 - 40_000, { head: OLD, answer: 'gone' }), 'again')
        assert.ok(s.claimNext(T0 - 30_000))
        s.logApproval(REPO, 1, OLD, T0 - 20_000)
        // an approval that stands, at another head, with another repository id
        const other: NewJob = {
          repo: REPO,
          number: 1,
          headSha: NEW,
          baseSha: sha(0xb1),
          baseRef: 'main',
          title: 'pull 1',
          author: 'sam-author',
          via: 'user',
          state: 'queued',
          source: 'notification',
        }
        s.saveCheck(
          {
            repo: REPO,
            number: 1,
            seenUpdatedAt: null,
            verdict: 'accepted',
            reason: null,
            baseline: false,
            checkedAt: T0 - 90_000,
            fingerprint: null,
            detail: null,
          },
          other,
        )
        const first = s.claimNext(T0 - 80_000)
        assert.ok(first)
        s.finish(first.id, 'done', T0 - 79_000, 0, false, undefined, {
          kind: 'approved',
          reviewId: 4100,
          postedHead: NEW,
          repositoryId: '4001',
        })
      },
    })
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('UNWATCHED  acme/api#1'), out)
    const store = await freshState()
    try {
      assert.deepEqual(
        store
          .listJobs()
          .map((j) => [j.headSha === OLD ? 'old' : 'new', j.state])
          .sort(),
        [
          ['new', 'done'],
          ['old', 'failed'],
        ],
      )
      assert.equal(store.listRecent(50).filter((n) => n.kind === 'needs_you').length, 1)
    } finally {
      store.close()
    }
  })

  it('a review that could not be closed is named, it is not copied (it is not a re-asked review), and the approval record is', async () => {
    await seedFolder({
      plain: true,
      write: (s) => {
        s.patchState(OWNER_LOGIN)
        s.pinRepository(REPO, '5001', T0)
        review(s, 1)
        s.logApproval(REPO, 1, OLD, T0 - 45_000)
      },
    })
    const m = await machine({
      history: (real) => ({
        ...real,
        readOld: (recover) =>
          real.readOld((store) =>
            recover(
              new Proxy(store, {
                get(target, prop) {
                  if (prop === 'finish') {
                    return () => {
                      throw new Error('disk full')
                    }
                  }
                  const value = Reflect.get(target, prop) as unknown
                  return typeof value === 'function' ? value.bind(target) : value
                },
              }),
            ),
          ),
      }),
    })
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('UNWATCHED  acme/api#1'), out)
    assert.ok(out.includes('could not be closed, so no notice was written'), out)
    assert.ok(out.includes('only if it is a re-asked review'), out)
    assert.ok(out.includes(`commit ${OLD.slice(0, 7)}`), out)
    const store = await freshState()
    try {
      assert.deepEqual(store.listJobs(), [])
      assert.equal(store.approvalLogged(REPO, 1, OLD), true)
    } finally {
      store.close()
    }
  })

  it('a review closed without its notice is named as such, and its job comes across with no notice', async () => {
    await seedFolder({
      plain: true,
      write: (s) => {
        s.patchState(OWNER_LOGIN)
        review(s, 1)
        s.logApproval(REPO, 1, OLD, T0 - 45_000)
      },
    })
    const m = await machine({
      history: (real) => ({
        ...real,
        readOld: (recover) =>
          real.readOld((store) =>
            recover(
              new Proxy(store, {
                get(target, prop) {
                  if (prop === 'finish') {
                    return (...a: unknown[]) => {
                      if (a[5] !== undefined) throw new Error('disk full')
                      return (target.finish as (...x: unknown[]) => unknown)(...a)
                    }
                  }
                  const value = Reflect.get(target, prop) as unknown
                  return typeof value === 'function' ? value.bind(target) : value
                },
              }),
            ),
          ),
      }),
    })
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('UNWATCHED  acme/api#1'), out)
    assert.ok(out.includes('its job carries over, but no notice could be written'), out)
    const store = await freshState()
    try {
      assert.deepEqual(
        store.listJobs().map((j) => [j.state, j.failure]),
        [['failed', 'approval:unrecorded-untold']],
      )
      assert.deepEqual(store.listRecent(50), [])
    } finally {
      store.close()
    }
  })

  it('a held Comment with no approval record is not an approval: it is left behind', async () => {
    const { out } = await afterReset((s) => {
      review(s, 1, { kind: 'posted', hold: 'held' })
    })
    assert.ok(out.includes("none of PRowlet's approvals was standing"), out)
    const store = await freshState()
    assert.deepEqual(store.listJobs(), [])
    store.close()
  })
})

describe('progress and signals', () => {
  it('prints a line before each slow step', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    const { out } = await m.prowlet('reset', '--yes')
    const at = (text: string): number => out.indexOf(text)
    assert.ok(at('Stopping the background service') >= 0, out)
    assert.ok(at('Stopping the background service') < at('Moving the history aside...'), out)
    assert.ok(
      at('Moving the history aside...') < at('Starting the background service again...'),
      out,
    )
    assert.ok(at('Starting the background service again...') < at('Waiting up to 90 seconds'), out)
  })

  it('a signal during the move is held: the files end consistent, the service is started, and the signal is reported', async () => {
    await seedFolder()
    let handler: ((signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => void) | undefined
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
      history: (real) => ({
        ...real,
        moveAside: (stamp) => {
          handler?.('SIGINT')
          return real.moveAside(stamp)
        },
      }),
    })
    m.ports.signals = {
      subscribe: (h) => {
        handler = h
        return () => {
          handler = undefined
        }
      },
    }
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 130)
    assert.ok(err.includes('SIGINT was received while the reset ran'), err)
    assert.ok(
      m.calls.some((c) => c.startsWith('launchctl bootstrap')),
      'the service was started again',
    )
    assert.deepEqual(await names(at('backups')), ['reset-20261125-210000'])
    const store = await freshState()
    assert.deepEqual(store.listJobs(), [])
    store.close()
    assert.equal(handler, undefined, 'the signal hold is released')
  })
})

describe('a stop that was given, and a listed job with a pid', () => {
  it('is reported as stopping, never as still running, and nothing is started', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
      answer: (line) =>
        line === 'launchctl print gui/501/dev.prowlet.service'
          ? ran(0, 'dev.prowlet.service = {\n\tpid = 900\n}\n')
          : undefined,
    })
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 1)
    assert.ok(err.includes('still stopping and may end up stopped'), err)
    assert.ok(!err.includes('still running'), err)
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
    assert.ok(!m.events.includes('move'))
  })
})

describe('a database that opens badly', () => {
  it('a file that cannot be opened for permission refuses, with its own sentence, and moves nothing', async () => {
    await seedFolder()
    await chmod(at('state.db'), 0o000)
    const m = await machine()
    const { code, err } = await m.prowlet('reset', '--yes')
    await chmod(at('state.db'), 0o600)
    assert.equal(code, 1)
    assert.ok(err.includes('could not be opened (EACCES)'), err)
    assert.ok(err.includes('nothing was moved'), err)
    assert.ok(!m.events.includes('move'))
  })

  it('a damaged page goes the unreadable way: paused, approvals off, nothing carried', async () => {
    await seedFolder({
      write: (s) => {
        for (let i = 0; i < 60; i++)
          s.addEvent(
            {
              kind: 'pass',
              repo: null,
              number: null,
              headSha: null,
              detail: `row ${i} ${'x'.repeat(200)}`,
            },
            T0 + i,
          )
      },
    })
    const bytes = await readFile(at('state.db'))
    bytes.fill(0xff, 4096, 12288)
    await writeFile(at('state.db'), bytes)
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('could not be read (corrupt)'), out)
    assert.ok(!out.includes('repository pin'), out)
    const store = await freshState()
    assert.equal(store.getState().paused, true)
    store.close()
  })
})

describe('every approval record is carried, not only the standing ones', () => {
  it('a settled approval’s record survives, so a later re-review is never taken for a first approval', async () => {
    await seedFolder({
      plain: true,
      write: (s) => {
        s.patchState(OWNER_LOGIN)
        s.pinRepository(REPO, '5001', T0)
        approve(s, 1)
        approve(s, 3, true)
      },
    })
    const m = await machine()
    await m.prowlet('reset', '--yes')
    const store = await freshState()
    assert.equal(store.approvalLogged(REPO, 1, OLD), true)
    assert.equal(
      store.approvalLogged(REPO, 3, OLD),
      true,
      'the settled approval’s record is kept too',
    )
    store.close()
  })
})

describe('the service manager’s tools lead their own process group', () => {
  it('every launchctl call of a reset asks for a group of its own, so a Ctrl-C reaches only the held command', async () => {
    await seedFolder()
    const m = await machine({
      rig: { files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 },
    })
    await m.prowlet('reset', '--yes')
    assert.ok(m.groups.some((g) => g.line.startsWith('launchctl bootout')))
    assert.ok(m.groups.some((g) => g.line.startsWith('launchctl bootstrap')))
    assert.deepEqual(
      m.groups.filter((g) => !g.group),
      [],
    )
  })
})

describe('a stop signal and when it counts', () => {
  const live = async () => ({ files: { [PLIST]: await plistOf() }, loaded: true, servicePid: 900 })
  const fakeSignals = (m: Awaited<ReturnType<typeof machine>>) => {
    const box: { handler: ((s: 'SIGINT' | 'SIGTERM' | 'SIGHUP') => void) | undefined } = {
      handler: undefined,
    }
    m.ports.signals = {
      subscribe: (h) => {
        box.handler = h
        return () => {
          box.handler = undefined
        }
      },
    }
    return box
  }

  it('one that arrives while the service is stopping cancels the reset: nothing moves, the service starts, the code is the signal’s', async () => {
    await seedFolder()
    const ref: { box?: ReturnType<typeof fakeSignals> } = {}
    const m = await machine({
      rig: await live(),
      answer: (line) => {
        if (line.startsWith('launchctl bootout')) ref.box?.handler?.('SIGTERM')
        return undefined
      },
    })
    ref.box = fakeSignals(m)
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 143)
    assert.ok(
      err.includes('SIGTERM was received before anything was moved, so nothing was moved'),
      err,
    )
    assert.ok(err.includes('The background service is running again'), err)
    assert.deepEqual(m.events, ['bootout', 'bootstrap'])
    assert.ok((await names()).includes('state.db'))
    assert.ok(!(await names()).includes('backups'))
  })

  it('one that arrives after the lock, before the move, cancels it too, with the lock released', async () => {
    await seedFolder()
    const ref: { box?: ReturnType<typeof fakeSignals> } = {}
    const m = await machine({
      rig: await live(),
      history: (real) => ({
        ...real,
        readOld: (recover) => {
          ref.box?.handler?.('SIGINT')
          return real.readOld(recover)
        },
      }),
    })
    ref.box = fakeSignals(m)
    const { code, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 130)
    assert.ok(err.includes('before anything was moved'), err)
    assert.deepEqual(m.events, ['bootout', 'lock', 'unlock', 'bootstrap'])
    assert.ok(!(await names()).includes('backups'))
  })

  it('the hold is released once the service has started: the heartbeat wait is not held', async () => {
    await seedFolder()
    const m = await machine({ rig: await live() })
    const box = fakeSignals(m)
    const holds: boolean[] = []
    const inner = m.ports.sleeper.sleep
    m.ports.sleeper = {
      sleep: (ms, signal) => {
        holds.push(box.handler !== undefined)
        return inner(ms, signal)
      },
    }
    const { code } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0)
    assert.ok(holds.length > 0)
    assert.deepEqual(holds.filter(Boolean), [])
  })
})

describe('a settings value that is not valid JSON', () => {
  it('goes the unreadable way: paused, approvals off, nothing carried, and the reason is said', async () => {
    await seedFolder()
    const sqlite = await loadSqlite()
    const db = new sqlite.DatabaseSync(at('state.db'))
    db.exec("INSERT OR REPLACE INTO kv (key, value) VALUES ('paused', 'not json{')")
    db.close()
    const m = await machine()
    const { code, out, err } = await m.prowlet('reset', '--yes')
    assert.equal(code, 0, err)
    assert.ok(out.includes('could not be read (corrupt)'), out)
    const store = await freshState()
    assert.equal(store.getState().paused, true)
    assert.equal(store.getState().approvalsOff, true)
    assert.equal(store.getState().requestChangesOff, true)
    store.close()
  })
})
