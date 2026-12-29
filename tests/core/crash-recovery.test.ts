// A hard kill (a crash) at each step boundary of `prowlet start`, with a real SQLite file on disk. The first
// process is abandoned at the kill point (see tests/crashRig.ts), and a second one is started on the same file
// against the same scripted GitHub, which remembers every review written. A power loss is not modelled: the
// store runs WAL with `synchronous = NORMAL`, under which a committed transaction may roll back after one.

import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { APPROVED_LINE, FOUND_LINE } from '../../src/core/approvalHolds.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { markerFor } from '../../src/core/marker.js'
import {
  APPROVAL_RESTART_SUMMARY,
  APPROVAL_UNCONFIRMED_SUMMARY,
} from '../../src/core/publishStep.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { fileLock } from '../../src/ports/lockfile.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import {
  APPROVE,
  DAY,
  DRAFT,
  HEAD1,
  HEAD2,
  MIN,
  POST,
  T0,
  boot,
  enqueue,
  killAt,
  newFolder,
  world,
} from '../crashRig.js'
import type { Boot, World } from '../crashRig.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

let folder: string
let worlds: World[]
let extra: WatchStore[]
beforeEach(() => {
  folder = newFolder()
  worlds = []
  extra = []
})
afterEach(() => {
  for (const store of [...extra, ...worlds.flatMap((w) => w.opened)]) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  rmSync(folder, { recursive: true, force: true })
})
const make = (): World => {
  const w = world(folder)
  worlds.push(w)
  return w
}

/** Lets the abandoned process run for a while and proves it did nothing after its kill point. */
const settled = async (first: Boot, w: World): Promise<void> => {
  const snapshot = (): string =>
    JSON.stringify([
      first.sleeps.length,
      w.clock.now(),
      first.store.listEvents(1000),
      first.store.listJobs(),
      first.store.listRecent(50),
      w.sent.length,
      w.reviews.length,
      w.writes,
    ])
  const before = snapshot()
  for (let i = 0; i < 20; i++) await nextTurn()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(snapshot(), before, 'the killed process did something after its kill point')
}

const jobStates = (store: WatchStore): string[] => store.listJobs().map((j) => j.state)
const kinds = (store: WatchStore): string[] => store.listRecent(50).map((n) => n.kind)

describe('a hard kill at each step of a review', () => {
  it('after the claim, before the review starts: the job comes back, is reviewed once, one draft, one notice', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const doomed = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    const reached = w.arm('after-claim')
    void doomed.start(DRAFT)
    await reached
    assert.deepEqual(jobStates(doomed.store), ['reviewing'], 'killed holding the claim')
    assert.equal(w.state.reviewerRuns, 0, 'no review had started')

    const second = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    const { code } = await second.start(DRAFT, 2)
    assert.equal(code, 143)
    assert.deepEqual(jobStates(second.store), ['done'])
    assert.equal(w.state.reviewerRuns, 1)
    assert.equal(w.writes.createPendingReview, 1)
    assert.equal(w.count('PENDING'), 1)
    assert.deepEqual(kinds(second.store), ['draft_ready'])
    assert.equal(
      second.store.reviewsOn(DAY),
      1,
      'the cap counts the one review, not the lost claim too',
    )
  })

  it('during the review (the engine never answers): same, and the day count is given back once', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'review', DRAFT)
    assert.deepEqual(jobStates(first.store), ['reviewing'])
    assert.equal(first.store.reviewsOn(DAY), 1)

    const second = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    await second.start(DRAFT, 2)
    assert.deepEqual(jobStates(second.store), ['done'])
    assert.equal(w.state.reviewerRuns, 2, 'the interrupted review ran again (it was never stored)')
    assert.equal(w.count('PENDING'), 1)
    assert.deepEqual(kinds(second.store), ['draft_ready'])
    assert.equal(second.store.reviewsOn(DAY), 1)
  })

  it('the old pass is ended before the requeued review starts, so two runs never overlap, and the history says so', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'review', DRAFT)
    assert.deepEqual(jobStates(first.store), ['reviewing'])

    const order: string[] = []
    const oldPassRuns = { alive: true }
    const second = await boot(w, {
      reviewer: () => {
        order.push(oldPassRuns.alive ? 'review started while the old pass ran' : 'review started')
        return panelReview({ kept: [finding('f1')] })
      },
      reclaim: () => {
        order.push(`cleanup saw the job ${jobStates(first.store).join(',')}`)
        oldPassRuns.alive = false
        return { ended: 1, cleared: 0, foldersRemoved: 1, kept: 0, heldJobs: [], problems: [] }
      },
    })
    await second.start(DRAFT, 2)
    assert.deepEqual(order, ['cleanup saw the job reviewing', 'review started'])
    assert.deepEqual(jobStates(second.store), ['done'])
    assert.ok(
      second.store
        .listEvents(50)
        .some((e) =>
          /ended 1 review process a service that was killed left running/.test(e.detail),
        ),
    )
  })

  it('a review whose old run would not end stays as it is: no second review beside the survivor, until a start can end it', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'review', DRAFT)
    const jobId = first.store.listJobs()[0]?.id as number
    assert.deepEqual(jobStates(first.store), ['reviewing'])

    const second = await boot(w, {
      reviewer: () => panelReview({ kept: [finding('f1')] }),
      reclaim: () => ({
        ended: 0,
        cleared: 0,
        foldersRemoved: 0,
        kept: 1,
        heldJobs: [jobId],
        problems: ['a review process a killed service left (group 700) would not end'],
      }),
    })
    await second.start(DRAFT, 2)
    assert.deepEqual(jobStates(second.store), ['reviewing'], 'not put back in the queue')
    assert.equal(w.state.reviewerRuns, 1, 'only the killed run ever started a review')
    assert.equal(second.store.reviewsOn(DAY), 1, 'the day count stays on the day')
    assert.ok(
      second.store
        .listEvents(50)
        .some((e) => /left as it is, not put back in the queue/.test(e.detail)),
    )

    const third = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    await third.start(DRAFT, 2)
    assert.deepEqual(jobStates(third.store), ['done'])
    assert.equal(w.state.reviewerRuns, 2)
  })

  it('after the review finished, before anything was published: nothing was written, one review is paid twice, one draft', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'before-publish', DRAFT)
    assert.equal(w.state.reviewerRuns, 1)
    assert.deepEqual(w.reviews, [], 'nothing on GitHub yet')
    assert.deepEqual(kinds(first.store), [])

    const second = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    await second.start(DRAFT, 2)
    assert.deepEqual(jobStates(second.store), ['done'])
    assert.equal(w.state.reviewerRuns, 2)
    assert.equal(w.count('PENDING'), 1)
    assert.deepEqual(kinds(second.store), ['draft_ready'])
  })

  it('after the draft was written, before it was recorded: the draft is found by its marker, recorded once, never written twice', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'after-draft', DRAFT)
    assert.equal(w.count('PENDING'), 1)
    assert.deepEqual(jobStates(first.store), ['reviewing'])

    const second = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    await second.start(DRAFT, 2)
    assert.deepEqual(jobStates(second.store), ['done'])
    assert.equal(w.count('PENDING'), 1, 'one draft on GitHub')
    assert.deepEqual(kinds(second.store), ['draft_ready'])
    const outcome = second.store.listOutcomes('acme/api', 1)
    assert.deepEqual(
      outcome.map((o) => [o.kind, o.reviewId]),
      [['draft', 9000]],
    )
    assert.ok(w.reviews[0]?.body.trimEnd().endsWith(markerFor(HEAD1) ?? '?'))
  })

  // Known gap (see "Crash and sleep" in src/core/README.md): the recovered job is dropped at the claim as
  // not_requested, so the Comment is never posted twice but is also never recorded or announced.
  it('after a Comment was posted, before it was recorded: never posted twice, and nothing left claimed', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'after-comment', POST)
    assert.equal(w.count('COMMENTED'), 1)
    assert.deepEqual(jobStates(first.store), ['reviewing'])

    const second = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    await second.start(POST, 2)
    assert.equal(w.count('COMMENTED'), 1, 'one Comment on GitHub')
    assert.equal(w.writes.createCommentReview, 1, 'and no second attempt to write one')
    assert.deepEqual(
      jobStates(second.store).filter((s) => s === 'reviewing'),
      [],
      'nothing left claimed',
    )
  })

  it(
    'after a Comment was posted, before it was recorded: the Comment is found and recorded as posted',
    { todo: 'documented gap: no record is written before a Comment, so nothing marks the job' },
    async () => {
      const w = make()
      const seed = await boot(w)
      enqueue(seed.store)
      await killAt(w, 'after-comment', POST)
      const second = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
      await second.start(POST, 2)
      assert.deepEqual(
        second.store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
        [['posted', 9000]],
        'the posted Comment is recorded',
      )
      assert.deepEqual(kinds(second.store), ['posted'])
    },
  )

  describe('after an approval was written, before it was recorded', () => {
    const run = async () => {
      const w = make()
      const seed = await boot(w, { reviewer: () => panelReview({}) })
      seed.store.pinRepository('acme/api', '5001', T0)
      enqueue(seed.store)
      const first = await killAt(w, 'after-approval', APPROVE, 1, () => panelReview({}))
      const before = jobStates(first.store)
      const second = await boot(w, { reviewer: () => panelReview({}) })
      await second.start(APPROVE, 3)
      return { w, before, second }
    }

    it('is never written twice, and nothing is left claimed', async () => {
      const { w, before, second } = await run()
      assert.deepEqual(before, ['reviewing'], 'killed holding the claim')
      assert.equal(w.count('APPROVED'), 1, 'one approval on GitHub')
      assert.equal(w.writes.createApprovalReview, 1, 'no second approval attempt')
      assert.equal(jobStates(second.store).includes('reviewing'), false)
      assert.equal(second.store.reviewsOn(DAY), 1, 'the review ran, so it stays counted')
    })

    it('is found by the head-move pass and recorded as approved, with a needs-you notice and an approved notice', async () => {
      const { w, second } = await run()
      assert.deepEqual(
        second.store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
        [['approved', 9000]],
      )
      assert.equal(kinds(second.store).filter((k) => k === 'approved').length, 1)
      assert.equal(kinds(second.store).filter((k) => k === 'needs_you').length, 1)
      assert.equal(w.writes.createApprovalReview, 1)
      assert.equal(second.store.listApprovalHolds(null, T0 + 7 * 24 * 60 * MIN).length, 0)
    })

    it('says at the restart that it stopped and is looking, not that it could not find the review', async () => {
      const { second } = await run()
      const notice = second.store.listRecent(50).find((n) => n.kind === 'needs_you')
      assert.equal(notice?.summary, APPROVAL_RESTART_SUMMARY)
      assert.notEqual(notice?.summary, APPROVAL_UNCONFIRMED_SUMMARY)
    })

    it('writes its own history line for a found approval, not the one for a hold whose cause cleared', async () => {
      const { second } = await run()
      const details = second.store.listEvents(1000).map((e) => e.detail)
      assert.ok(details.includes(FOUND_LINE), JSON.stringify(details))
      assert.equal(details.includes(APPROVED_LINE), false, JSON.stringify(details))
    })

    it('leaves no reminder for the needs-you notice once the approval is found', async () => {
      const { w } = await run()
      w.clock.set(w.clock.now() + 5 * 60 * MIN)
      const third = await boot(w, { reviewer: () => panelReview({}) })
      await third.start(APPROVE, 3)
      assert.equal(
        kinds(third.store).includes('reminder'),
        false,
        'no reminder for a needs-you item that was settled',
      )
      assert.equal(
        w.sent.some((e) => e.kind === 'reminder'),
        false,
      )
    })

    it('is withdrawn once when the head moves, five minutes later', async () => {
      const { w, second } = await run()
      w.state.head = HEAD2
      w.clock.set(w.clock.now() + 5 * MIN)
      const third = await boot(w, { reviewer: () => panelReview({}) })
      await third.start(APPROVE, 2)
      assert.equal(w.writes.dismissReview, 1, 'dismissed exactly once')
      assert.equal(w.reviews.find((r) => r.id === 9000)?.state, 'DISMISSED')
      assert.equal(second.store.listOutcomes('acme/api', 1)[0]?.approvalSettled, true)
    })
  })

  it('an approval asked for again, written just before a crash, is found after the restart like any other', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    await seed.start(POST, 2)
    assert.equal(w.count('COMMENTED'), 1, 'the first review is a Comment')
    assert.equal(seed.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    const first = await killAt(w, 'after-approval', APPROVE, 1, () => panelReview({}))
    assert.equal(w.count('APPROVED'), 1, 'the second opinion approved')
    assert.ok(
      w.reviews
        .find((r) => r.state === 'APPROVED')
        ?.body?.startsWith(`${titleLine(APPROVED_TITLE)}\n\nReviewed again, as asked.`),
      'and its lead opens with the asked-again sentence',
    )
    assert.deepEqual(jobStates(first.store), ['reviewing'])
    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 3)
    assert.equal(w.writes.createApprovalReview, 1, 'never written twice')
    assert.deepEqual(
      second.store.listOutcomes('acme/api', 1).map((o) => o.kind),
      ['approved'],
      'found by the head-move pass and recorded',
    )
  })

  it('after an approval record was written, before the approval was: needs you, no approval, no second paid review, the hold settles after a day', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: () => panelReview({}) })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await killAt(w, 'before-approval-write', APPROVE, 1, () => panelReview({}))
    assert.equal(first.store.approvalLogged('acme/api', 1, HEAD1), true, 'the record is there')
    assert.deepEqual(w.reviews, [], 'nothing was written to GitHub')

    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 3)
    assert.equal(w.state.reviewerRuns, 1, 'no second paid review')
    assert.equal(w.writes.createApprovalReview, 0)
    assert.equal(w.writes.createCommentReview, 0)
    assert.deepEqual(w.reviews, [])
    assert.deepEqual(jobStates(second.store), ['done'])
    assert.deepEqual(
      second.store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
      [['needs_you', null]],
    )
    assert.deepEqual(kinds(second.store), ['needs_you'])
    const open = second.store.listApprovalHolds(null, T0 + 7 * 24 * 60 * MIN)
    assert.deepEqual(
      open.map((h) => h.kind),
      ['unconfirmed'],
      'the approval is still unconfirmed',
    )

    w.clock.set(w.clock.now() + 25 * 60 * MIN)
    const third = await boot(w, { reviewer: () => panelReview({}) })
    await third.start(APPROVE, 2)
    assert.deepEqual(third.store.listApprovalHolds(null, w.clock.now() + 7 * 24 * 60 * MIN), [])
    assert.equal(w.state.reviewerRuns, 1)
    assert.deepEqual(w.reviews, [])
  })

  it('a review killed before it was published, with approval on and no record: put back in the queue, count given back, reviewed again', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: () => panelReview({}) })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await killAt(w, 'review', APPROVE, 1, () => panelReview({}))
    assert.equal(first.store.reviewsOn(DAY), 1)
    assert.equal(first.store.approvalLogged('acme/api', 1, HEAD1), false)

    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 3)
    assert.equal(w.state.reviewerRuns, 2, 'reviewed again')
    assert.deepEqual(
      second.store
        .listEvents(50)
        .filter((e) => e.kind === 'review_requeued')
        .map((e) => e.detail),
      ['1 interrupted review put back in the queue'],
    )
    assert.equal(
      second.store.reviewsOn(DAY),
      1,
      'the lost claim was given back and the new one counted',
    )
    assert.equal(w.count('APPROVED'), 1)
  })

  it('a claimed job whose head is already approved and recorded is left alone: put back in the queue, no second notice or hold', async () => {
    const w = make()
    const approver = await boot(w, { reviewer: () => panelReview({}) })
    approver.store.pinRepository('acme/api', '5001', T0)
    enqueue(approver.store)
    await approver.start(APPROVE, 1)
    assert.deepEqual(
      approver.store.listOutcomes('acme/api', 1).map((o) => o.kind),
      ['approved'],
    )
    const before = kinds(approver.store)
    const sqlite = await loadSqlite()
    const db = new sqlite.DatabaseSync(join(folder, 'state.db'))
    try {
      db.exec(`UPDATE jobs SET state = 'reviewing'`)
    } finally {
      db.close()
    }
    assert.equal(approver.store.listJobs(['reviewing']).length, 1)

    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 1)
    assert.deepEqual(
      second.store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
      [['approved', 9000]],
      'still the one outcome',
    )
    assert.deepEqual(kinds(second.store), before, 'no new notice')
    assert.deepEqual(second.store.listApprovalHolds(null, T0 + 7 * 24 * 60 * MIN), [])
    assert.equal(w.writes.createApprovalReview, 1)
    assert.equal(
      second.store.listEvents(50).filter((e) => e.kind === 'review_requeued').length,
      1,
      'it went back in the queue, as any interrupted review does',
    )
  })

  it('during the head-move pass, after an approval was dismissed and before that was recorded: not dismissed twice, one re-review', async () => {
    const w = make()
    const seed = await boot(w)
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const approver = await boot(w, { reviewer: () => panelReview({}) })
    await approver.start(APPROVE, 1)
    assert.equal(w.count('APPROVED'), 1, 'precondition: an approval stands')
    assert.deepEqual(
      approver.store.listOutcomes('acme/api', 1).map((o) => o.kind),
      ['approved'],
    )

    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 10 * MIN)
    const first = await boot(w)
    const reached = w.arm('after-dismiss')
    void first.start(APPROVE, 2)
    await reached
    assert.equal(w.count('DISMISSED'), 1)

    const second = await boot(w)
    await second.start(APPROVE, 2)
    assert.equal(w.writes.dismissReview, 1, 'never dismissed twice')
    assert.equal(
      w.reviews.find((r) => r.id === 9000)?.state,
      'DISMISSED',
      'the old approval stays withdrawn',
    )
    assert.ok(w.count('APPROVED') <= 1, 'at most one approval, for the moved head')
    assert.ok(
      w.reviews.filter((r) => r.commit_id === HEAD1).length === 1,
      'one review of the old head',
    )
    const forNewHead = second.store.listJobs().filter((j) => j.headSha === HEAD2)
    assert.ok(
      forNewHead.length <= 1,
      `at most one job for the moved head, saw ${forNewHead.length}`,
    )
    const rereviews = second.store.listRereviews().reduce((n, r) => n + r.count, 0)
    assert.ok(rereviews <= 1, `at most one re-review queued, saw ${rereviews}`)
  })

  it('during a notification send, after the send and before it was marked: the owner is told again, never more than twice, never none', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    const first = await killAt(w, 'send', DRAFT, 2)
    await settled(first, w)
    assert.equal(w.sent.length, 1, 'the notice left the machine before the kill')
    assert.equal(first.store.countUnsent(), 1, 'but is still unmarked')

    const second = await boot(w)
    await second.start(DRAFT, 3)
    assert.equal(w.sent.length, 2, 'sent again after the restart: at least once')
    assert.equal(second.store.countUnsent(), 0)
    await second.start(DRAFT, 2)
    assert.equal(w.sent.length, 2, 'and not a third time')
    assert.equal(w.count('PENDING'), 1)
  })

  it('a second recovery call finds nothing and does not give the day back twice', async () => {
    const w = make()
    const seed = await boot(w)
    enqueue(seed.store)
    enqueue(seed.store, 2)
    seed.store.claimNext(T0)
    seed.store.addReviews(DAY, 1)
    const dayOf = (): string => DAY
    assert.equal(seed.store.releaseInterrupted(T0 + MIN, dayOf), 1)
    assert.equal(seed.store.reviewsOn(DAY), 0)
    seed.store.addReviews(DAY, 1)
    assert.equal(seed.store.releaseInterrupted(T0 + 2 * MIN, dayOf), 0)
    assert.equal(seed.store.reviewsOn(DAY), 1, 'the second call took nothing back')
  })
})

describe('what the file and the lock look like after the process dies for real', () => {
  const dist = fileURLToPath(new URL('../../', import.meta.url))
  const sqliteUrl = pathToFileURL(join(dist, 'src/ports/sqlite.js')).href
  const lockUrl = pathToFileURL(join(dist, 'src/ports/lockfile.js')).href
  const procUrl = pathToFileURL(join(dist, 'src/ports/process.js')).href

  /** Runs a script in a child node process that ends by killing itself with SIGKILL, as a hard kill would. */
  async function killChild(script: string): Promise<void> {
    const ran = await nodeProcesses.run(
      process.execPath,
      ['--input-type=module', '-e', `${script}\nprocess.kill(process.pid, 'SIGKILL')\n`],
      { cwd: folder, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 30_000 },
    )
    assert.equal(ran.exit.signal, 'SIGKILL', `the child did not reach its kill: ${ran.stderr}`)
  }

  it('half a transaction is rolled back on reopen; what was committed before it is kept', async () => {
    const path = join(folder, 'state.db')
    const seed = await openWatchStore(path)
    enqueue(seed)
    seed.claimNext(T0)
    seed.patchState({ login: 'committed-before' })
    seed.close()
    const script = `
      const { loadSqlite } = await import(${JSON.stringify(sqliteUrl)})
      const { DatabaseSync } = await loadSqlite()
      const db = new DatabaseSync(${JSON.stringify(path)})
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('BEGIN IMMEDIATE')
      db.exec("UPDATE jobs SET state = 'done'")
      db.exec("INSERT INTO kv (key, value) VALUES ('half', '\\"written\\"')")
      const big = 'x'.repeat(1024 * 1024)
      const insert = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)')
      for (let i = 0; i < 12; i++) insert.run('filler' + i, big)
    `
    await killChild(script)

    const reopened = await openWatchStore(path)
    extra.push(reopened)
    assert.deepEqual(
      reopened.listJobs().map((j) => j.state),
      ['reviewing'],
      'the half-written done is gone',
    )
    assert.equal(reopened.getState().login, 'committed-before')
    assert.equal(
      reopened.releaseInterrupted(T0, () => DAY),
      1,
    )
    assert.deepEqual(
      reopened.listJobs().map((j) => j.state),
      ['queued'],
    )
  })

  it('a lock held by a process that was killed does not block the next start', async () => {
    const lockPath = join(folder, 'prowlet.lock')
    const script = `
      const { fileLock } = await import(${JSON.stringify(lockUrl)})
      const { nodeProcesses } = await import(${JSON.stringify(procUrl)})
      const taken = await fileLock({ path: ${JSON.stringify(lockPath)}, processes: nodeProcesses, selfPid: process.pid }).acquire()
      if (!taken.ok) throw new Error('the lock was not taken')
    `
    await killChild(script)
    assert.ok(existsSync(lockPath), 'the dead process left its lock file behind')
    const next = await fileLock({
      path: lockPath,
      processes: nodeProcesses,
      selfPid: process.pid,
    }).acquire()
    assert.equal(next.ok, true, 'taken over, not refused')
    if (next.ok) await next.release()
  })
})
