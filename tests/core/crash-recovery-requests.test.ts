// A hard kill at the two step boundaries of a request for changes, with a real SQLite file on disk and a scripted GitHub that
// remembers every review written (see tests/crashRig.ts): after the ledger row and before the request, and after the request
// and before it is recorded. Either way there is one request at most, the owner is told, and the head-move pass finds the
// review by its marker or gives the row up.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { WatchStore } from '../../src/core/watch-ports.js'
import { fingerprintOf } from '../../src/core/earlierFindings.js'
import { REQUEST_RESTART_SUMMARY } from '../../src/core/publishStep.js'
import {
  HEAD1,
  HEAD2,
  MIN,
  REQUESTS,
  T0,
  boot,
  enqueue,
  killAt,
  newFolder,
  world,
} from '../crashRig.js'
import type { World } from '../crashRig.js'
import { APPROVED_TITLE, REQUESTED_TITLE, titleLine } from '../../src/core/reviewText.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

let folder: string
let worlds: World[]
beforeEach(() => {
  folder = newFolder()
  worlds = []
})
afterEach(() => {
  for (const store of worlds.flatMap((w) => w.opened) as WatchStore[]) {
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
const asks = () => panelReview({ kept: [finding('f1', { severity: 'blocker' })] })

describe('a request for changes, end to end', () => {
  it('writes the row, the one request and the record, and tells the owner', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: asks })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 2)
    assert.equal(w.writes.createChangesReview, 1)
    assert.deepEqual(
      [w.writes.createCommentReview, w.writes.createApprovalReview, w.writes.createPendingReview],
      [0, 0, 0],
    )
    const row = second.store.liveChangeRequest('acme/api', 1)
    assert.equal(row?.state, 'standing')
    assert.equal(row?.reviewId, w.reviews[0]?.id)
    assert.equal(row?.headSha, HEAD1)
    assert.equal(w.reviews[0]?.state, 'CHANGES_REQUESTED')
    const sent = w.reviews[0]?.body ?? ''
    assert.ok(sent.startsWith(`${titleLine(REQUESTED_TITLE)}\n`), sent)
    assert.match(sent, /can also dismiss it\./)
    assert.match(sent, /\nPosted by PRowlet for @/)
    assert.deepEqual(
      second.store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
      [['posted', w.reviews[0]?.id]],
    )
    assert.equal(second.store.getLatestReviewRecord('acme/api', 1)?.postedKind, 'changes_requested')
    assert.ok(w.sent.some((e) => e.summary === 'Requested changes: 1 blocker.'))
  })

  it('off unless asked for: the same review on a repository that did not opt in is a Comment', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: asks })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS.replace('request_changes = true', 'request_changes = false'), 2)
    assert.equal(w.writes.createChangesReview, 0)
    assert.equal(w.writes.createCommentReview, 1)
    assert.equal(second.store.liveChangeRequest('acme/api', 1), null)
    // a repository that never asked is not told about a request that was never decided: the policy was never asked to request
    assert.ok(
      !w.sent.some((e) => e.summary?.includes('Not requested because')),
      JSON.stringify(w.sent.map((e) => e.summary)),
    )
  })

  it('with the owner’s switch off it is a Comment, and nothing is logged', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: asks })
    seed.store.pinRepository('acme/api', '5001', T0)
    seed.store.patchState({ requestChangesOff: true })
    enqueue(seed.store)
    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 2)
    assert.equal(w.writes.createChangesReview, 0)
    assert.equal(w.writes.createCommentReview, 1)
    assert.equal(second.store.liveChangeRequest('acme/api', 1), null)
  })
})

describe('a crash while requesting changes', () => {
  it('after the ledger row, before the request: needs you, no request, no second paid review, and the row is given up once the pull request moves on', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: asks })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await killAt(w, 'before-request-write', REQUESTS, 1, asks)
    assert.equal(first.store.liveChangeRequest('acme/api', 1)?.state, 'writing', 'the row is there')
    assert.deepEqual(w.reviews, [], 'nothing was written to GitHub')

    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 3)
    assert.equal(w.state.reviewerRuns, 1, 'no second paid review')
    assert.equal(w.writes.createChangesReview, 0, 'no request')
    assert.deepEqual([w.writes.createCommentReview, w.writes.createApprovalReview], [0, 0])
    assert.deepEqual(
      second.store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
      [['needs_you', null]],
    )
    assert.ok(w.sent.some((e) => e.summary === REQUEST_RESTART_SUMMARY))
    assert.equal(
      second.store.liveChangeRequest('acme/api', 1)?.state,
      'writing',
      'still being looked for',
    )

    // a day later nothing was found: the row is given up with a notice, and a new request may be made
    w.clock.set(w.clock.now() + 25 * 60 * MIN)
    const third = await boot(w, { reviewer: asks })
    await third.start(REQUESTS, 2)
    assert.equal(third.store.liveChangeRequest('acme/api', 1), null)
    assert.equal(w.state.reviewerRuns, 1)
    assert.equal(w.writes.createChangesReview, 0)
  })

  it('after the request, before it is recorded: the pass finds the review by its marker, and there is one request', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: asks })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await killAt(w, 'after-request', REQUESTS, 1, asks)
    assert.equal(first.store.liveChangeRequest('acme/api', 1)?.state, 'writing')
    assert.equal(w.reviews.length, 1)
    assert.equal(w.reviews[0]?.state, 'CHANGES_REQUESTED')

    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 3)
    assert.equal(w.state.reviewerRuns, 1, 'no second paid review')
    assert.equal(w.writes.createChangesReview, 1, 'one request, never a second')
    const row = second.store.liveChangeRequest('acme/api', 1)
    assert.equal(row?.state, 'standing')
    assert.equal(row?.reviewId, w.reviews[0]?.id)
    assert.equal(w.reviews.length, 1)
  })
})

describe('a request for changes over its whole life', () => {
  const REQUESTS_AND_APPROVES = `${REQUESTS}approve = true\naccept_stale_approval = true\n`

  async function requested(config: string) {
    const w = make()
    const seed = await boot(w, { reviewer: asks })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await boot(w, { reviewer: asks })
    await first.start(config, 2)
    assert.equal(w.writes.createChangesReview, 1)
    return { w, first }
  }

  it('the owner dismisses the finding it rests on: the next pass takes the request back, with the fixed message', async () => {
    const { w, first } = await requested(REQUESTS)
    const key = fingerprintOf('src/a.ts', 'correctness', 'title f1')
    first.store.dismissFinding({
      repo: 'acme/api',
      number: 1,
      fingerprint: key,
      title: 'title f1',
      reason: 'fine as it is',
      severity: 'blocker',
      security: false,
      headSha: HEAD1,
      now: w.clock.now(),
    })
    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 2)
    assert.equal(w.writes.dismissReview, 1)
    assert.equal(w.reviews[0]?.state, 'DISMISSED')
    assert.equal(second.store.liveChangeRequest('acme/api', 1), null)
    assert.equal(w.writes.createChangesReview, 1, 'no second request')
  })

  it('the owner dismisses the request itself on GitHub, then asks for the same head again: the row is settled, and a fresh request goes out', async () => {
    const { w, first } = await requested(REQUESTS)
    const jobId = first.store.liveChangeRequest('acme/api', 1)?.jobId
    const firstReview = w.reviews[0]
    assert.ok(firstReview)
    firstReview.state = 'DISMISSED'
    w.clock.set(w.clock.now() + 30 * MIN)
    assert.match((await first.ask(REQUESTS)).out, /to be reviewed again/)
    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 4)
    assert.equal(w.writes.dismissReview, 0, 'PRowlet dismissed nothing')
    assert.equal(w.state.reviewerRuns, 2, 'the head was reviewed again')
    assert.equal(w.writes.createChangesReview, 2, 'a fresh request went out')
    const row = second.store.liveChangeRequest('acme/api', 1)
    assert.equal(row?.state, 'standing')
    assert.equal(row?.jobId, jobId, 'by the same job, on a row of its own')
    assert.equal(row?.reviewId, w.reviews[1]?.id)
  })

  it('the owner dismisses the finding it rests on and takes the dismissal back, asked again on the same head: the row is settled, and a fresh request goes out', async () => {
    const { w, first } = await requested(REQUESTS)
    const jobId = first.store.liveChangeRequest('acme/api', 1)?.jobId
    const firstReview = w.reviews[0]
    assert.ok(firstReview)
    const key = fingerprintOf('src/a.ts', 'correctness', 'title f1')
    first.store.dismissFinding({
      repo: 'acme/api',
      number: 1,
      fingerprint: key,
      title: 'title f1',
      reason: 'fine as it is',
      severity: 'blocker',
      security: false,
      headSha: HEAD1,
      now: w.clock.now(),
    })
    const second = await boot(w, { reviewer: asks })
    await second.start(REQUESTS, 2)
    assert.equal(w.writes.dismissReview, 1)
    assert.equal(second.store.liveChangeRequest('acme/api', 1), null, 'the row is settled')
    // the owner changes their mind and asks for the same head again
    w.clock.set(w.clock.now() + 30 * MIN)
    second.store.revokeDismissal('acme/api', 1, key, w.clock.now())
    assert.equal(second.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    const third = await boot(w, { reviewer: asks })
    await third.start(REQUESTS, 3)
    assert.equal(w.state.reviewerRuns, 2, 'the head was reviewed again')
    assert.equal(w.writes.createChangesReview, 2, 'a fresh request went out')
    const row = third.store.liveChangeRequest('acme/api', 1)
    assert.equal(row?.state, 'standing')
    assert.equal(row?.headSha, HEAD1, 'on the same head')
    assert.equal(row?.jobId, jobId, 'by the same job, on a row of its own')
    assert.equal(row?.reviewId, w.reviews[1]?.id)
    assert.deepEqual(third.store.changeRequestIds('acme/api', 1), [
      firstReview.id,
      w.reviews[1]?.id,
    ])
  })

  it('a push that fixes it: the follow-up review takes the request back and approves in the same breath', async () => {
    const { w, first } = await requested(REQUESTS_AND_APPROVES)
    const row = first.store.liveChangeRequest('acme/api', 1)
    assert.ok(row)
    w.state.head = HEAD2
    const fixed = () =>
      panelReview({
        earlier: {
          entries: [
            {
              key: row.findingKeys[0] ?? '',
              title: 'title f1',
              path: 'src/a.ts',
              severity: 'blocker',
              status: 'fixed',
              cited: 'src/a.ts:11',
            },
          ],
        },
        lenses: ['correctness', 'intent', 'followup' as never],
      })
    w.clock.set(w.clock.now() + 30 * MIN)
    const second = await boot(w, { reviewer: fixed, advance: () => 6 * MIN })
    await second.start(REQUESTS_AND_APPROVES, 8)
    assert.equal(w.writes.dismissReview, 1, 'the request was taken back')
    assert.equal(w.writes.createChangesReview, 1, 'and never made twice')
    assert.equal(w.writes.createApprovalReview, 1, 'the approval followed in the same review')
    assert.ok(
      w.reviews.some(
        (r) =>
          r.state === 'APPROVED' &&
          r.body.startsWith(
            `${titleLine(APPROVED_TITLE)}\n\nThe earlier request for changes is taken back: `,
          ),
      ),
      JSON.stringify(w.reviews.map((r) => [r.state, r.body.slice(0, 60)])),
    )
    assert.equal(second.store.liveChangeRequest('acme/api', 1), null)
  })

  it('a push that changes nothing: the follow-up review finds the problem again and the request stands, with a Comment that says so', async () => {
    const { w } = await requested(REQUESTS)
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const second = await boot(w, { reviewer: asks, advance: () => 6 * MIN })
    await second.start(REQUESTS, 8)
    assert.equal(w.writes.dismissReview, 0)
    assert.equal(w.writes.createChangesReview, 1, 'no second request')
    const comment = w.reviews.find((r) => r.state === 'COMMENTED')
    assert.ok(
      comment?.body.startsWith(
        `${titleLine('🔴 The request for changes stands')}\n\nThe problem below is in this commit.`,
      ),
      JSON.stringify(w.reviews.map((r) => [r.state, r.body.slice(0, 50)])),
    )
    assert.equal(second.store.liveChangeRequest('acme/api', 1)?.state, 'standing')
  })
})
