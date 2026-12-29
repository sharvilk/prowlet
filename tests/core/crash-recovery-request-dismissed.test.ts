// A request for changes the owner dismisses by hand on GitHub, over the crash rig (a real SQLite file and a scripted GitHub
// that remembers its reviews). The pass settles the row when it reads the request as dismissed, so nothing says it still stands
// and a later approval is not held; and after such a dismissal PRowlet does not request changes again by itself, but only when
// the owner asks for a review. A dismissal PRowlet sent itself (a crash between the dismissal and the row) is not the owner's.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { fingerprintOf } from '../../src/core/earlierFindings.js'
import { REQUEST_DISMISSED_SENTENCE } from '../../src/core/publishStep.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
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
import type { Boot, World } from '../crashRig.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

const APPROVES = `${REQUESTS}approve = true\naccept_stale_approval = true\n`
const NO_FOLLOW_UP = `${REQUESTS}[rereview]\non_new_commits = false\n`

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
const f1 = finding('f1', { severity: 'blocker', path: 'src/a.ts', line: 11 })
const f9 = finding('f9', { severity: 'blocker', path: 'src/c.ts', line: 7 })
const bad = () => panelReview({ kept: [f1] })
const clean = () => panelReview({})
const fixedNow = (key: string) => () =>
  panelReview({
    earlier: {
      entries: [
        {
          key,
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

/** The request, written and standing. */
async function standingRequest(): Promise<{ w: World; first: Boot }> {
  const w = make()
  const seed = await boot(w, { reviewer: bad })
  seed.store.pinRepository('acme/api', '5001', T0)
  enqueue(seed.store)
  const first = await boot(w, { reviewer: bad })
  await first.start(REQUESTS, 2)
  assert.equal(w.reviews[0]?.state, 'CHANGES_REQUESTED')
  return { w, first }
}

/** The owner dismisses PRowlet's request on GitHub. */
function dismissNow(w: World): void {
  const review = w.reviews[0]
  assert.ok(review)
  review.state = 'DISMISSED'
}

/** The request, written; the owner then dismisses it on GitHub. */
async function requestedThenDismissed(config: string): Promise<{ w: World; first: Boot }> {
  const w = make()
  const seed = await boot(w, { reviewer: bad })
  seed.store.pinRepository('acme/api', '5001', T0)
  enqueue(seed.store)
  const first = await boot(w, { reviewer: bad })
  await first.start(config, 2)
  assert.equal(w.reviews[0]?.state, 'CHANGES_REQUESTED')
  const review = w.reviews[0]
  assert.ok(review)
  review.state = 'DISMISSED'
  return { w, first }
}

const row = (b: Boot) => b.store.liveChangeRequest('acme/api', 1)
const comments = (w: World) => w.reviews.filter((r) => r.state === 'COMMENTED')

/** A review of a new head, queued and not started: the newest job of the pull request. */
async function queuedHead(w: World, head: string): Promise<Boot> {
  w.state.head = head
  w.clock.set(w.clock.now() + MIN)
  const b = await boot(w, { reviewer: bad })
  b.store.saveCheck(
    {
      repo: 'acme/api',
      number: 1,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: w.clock.now(),
      fingerprint: null,
      detail: null,
    },
    {
      repo: 'acme/api',
      number: 1,
      headSha: head,
      baseSha: 'b1'.padStart(40, '0'),
      baseRef: 'main',
      title: 'a title',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  return b
}

/** Runs the next review and does `during` while the reviewer is working on it. */
async function running(w: World, during: () => Promise<void>): Promise<Boot> {
  w.clock.set(w.clock.now() + 30 * MIN)
  let open = (): void => undefined
  w.state.reviewGate = new Promise<void>((resolve) => void (open = resolve))
  const entered = new Promise<'entered'>(
    (resolve) => void (w.state.enteredReview = () => resolve('entered')),
  )
  const b = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
  const done = b.start(REQUESTS, 8)
  const first = await Promise.race([entered, done.then(() => 'ended' as const)])
  assert.equal(first, 'entered', 'a review was running')
  await during()
  w.state.reviewGate = null
  open()
  await done
  return b
}

/** What a review says when an earlier request for changes still stands. */
const STANDS_SAID = /request for changes stands|problems? below|still stands/

describe('a request the owner dismissed by hand on GitHub', () => {
  it('no review follows: the pass settles the row, so nothing lists it as standing, and posts nothing', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    const second = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await second.start(REQUESTS, 144)
    assert.equal(row(second), null, 'settled')
    assert.deepEqual(second.store.listStandingChangeRequests(), [])
    assert.equal(w.writes.dismissReview, 0, 'PRowlet wrote nothing to dismiss')
    assert.deepEqual(
      [w.writes.createCommentReview, w.writes.createChangesReview, w.state.reviewerRuns],
      [0, 1, 1],
    )
    assert.ok(
      second.store
        .listEvents(50)
        .some((e) => e.detail.includes('found its request for changes dismissed')),
    )
  })

  it('a review of a new commit, problem still there: a Comment that says it is a Comment, not that a request still stands', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const second = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await second.start(REQUESTS, 8)
    assert.equal(row(second), null)
    assert.equal(w.state.reviewerRuns, 2)
    assert.equal(w.writes.createChangesReview, 1, 'no second request by itself')
    const [comment] = comments(w)
    assert.ok(comment, 'the review went out as a Comment')
    assert.doesNotMatch(comment.body, STANDS_SAID)
    assert.ok(
      w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE),
      JSON.stringify(w.sent.map((e) => e.summary)),
    )
    assert.ok(!w.sent.some((e) => e.summary?.includes('still stands')))
  })

  it('four pushes with a push no longer reviewing: no paid review and no Comment, as with no request at all', async () => {
    const { w } = await requestedThenDismissed(NO_FOLLOW_UP)
    const quiet = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await quiet.start(NO_FOLLOW_UP, 4)
    assert.equal(row(quiet), null)
    for (let i = 1; i <= 4; i++) {
      w.state.head = `c${i}`.padStart(40, '0')
      w.clock.set(w.clock.now() + 60 * MIN)
      const next = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
      await next.start(NO_FOLLOW_UP, 8)
    }
    assert.equal(w.state.reviewerRuns, 1, 'no paid review')
    assert.equal(w.writes.createCommentReview, 0, 'no Comment')
  })

  it('a clean review that answers nothing about the old problem still approves: the request does not hold it', async () => {
    const { w } = await requestedThenDismissed(APPROVES)
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const second = await boot(w, { reviewer: clean, advance: () => 6 * MIN })
    await second.start(APPROVES, 8)
    assert.equal(w.writes.createApprovalReview, 1)
    assert.ok(!w.reviews.some((r) => STANDS_SAID.test(r.body)))
    assert.equal(row(second), null)
  })

  it('a review that answers the problem fixed with a citation approves, and says nothing false', async () => {
    const { w, first } = await requestedThenDismissed(APPROVES)
    const key = first.store.liveChangeRequest('acme/api', 1)?.findingKeys[0] ?? ''
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const second = await boot(w, { reviewer: fixedNow(key), advance: () => 6 * MIN })
    await second.start(APPROVES, 8)
    assert.equal(w.writes.createApprovalReview, 1)
    assert.equal(w.writes.dismissReview, 0, 'nothing left to dismiss')
    assert.ok(!w.reviews.some((r) => STANDS_SAID.test(r.body)))
    assert.ok(!w.sent.some((e) => e.summary?.includes('still stands')))
    assert.equal(row(second), null)
  })

  it('the owner asks for a review of it afterwards: it may request changes again', async () => {
    const { w, first } = await requestedThenDismissed(REQUESTS)
    const quiet = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await quiet.start(REQUESTS, 4)
    assert.equal(row(quiet), null)
    // after the dismissal, and a push: the review is a Comment; asking for it again lets it request
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const second = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await second.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 1)
    assert.equal(comments(w).length, 1)
    assert.equal(second.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    const third = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await third.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 2, 'asked, so it asks for changes again')
    assert.equal(row(third)?.state, 'standing')
    void first
  })

  it('the owner asks while the request stands, dismisses it on GitHub a day later, and a push follows: a Comment, never a request', async () => {
    const w = make()
    const seed = await boot(w, { reviewer: bad })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await boot(w, { reviewer: bad })
    await first.start(REQUESTS, 2)
    w.clock.set(w.clock.now() + 30 * MIN)
    assert.equal(first.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    const asked = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await asked.start(REQUESTS, 6)
    assert.equal(w.writes.createChangesReview, 1, 'the asked review found the request standing')
    const review = w.reviews[0]
    assert.ok(review)
    review.state = 'DISMISSED'
    w.clock.set(w.clock.now() + 24 * 60 * MIN)
    const pass = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await pass.start(REQUESTS, 4)
    assert.equal(pass.store.hasOwnerDismissedRequest('acme/api', 1), true)
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const push = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await push.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 1, 'no second request by itself')
    assert.ok(comments(w).length >= 1)
    assert.ok(w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
  })

  it('the owner dismisses it and asks for a review before PRowlet noticed: it requests again at once', async () => {
    const { w, first } = await requestedThenDismissed(REQUESTS)
    w.clock.set(w.clock.now() + 30 * MIN)
    assert.match((await first.ask(REQUESTS)).out, /to be reviewed again/)
    const second = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await second.start(REQUESTS, 6)
    assert.equal(w.writes.createChangesReview, 2)
    assert.equal(row(second)?.state, 'standing')
    assert.equal(row(second)?.headSha, HEAD1)
    assert.ok(!w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
  })

  it('an ask that did not look first (the look failed) lifts nothing: the dismissal is noticed after it and the asked review is a Comment', async () => {
    const { w, first } = await requestedThenDismissed(REQUESTS)
    w.clock.set(w.clock.now() + 30 * MIN)
    assert.equal(first.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    const second = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await second.start(REQUESTS, 6)
    assert.equal(w.writes.createChangesReview, 1, 'no second request')
    assert.equal(comments(w).length, 1)
    assert.ok(w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
  })

  /** The asked review, run after the owner dismissed the request, and then the review of a push. */
  async function askedThenDismissed(w: World): Promise<void> {
    dismissNow(w)
    w.clock.set(w.clock.now() + 30 * MIN)
    const asked = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await asked.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 1, 'the asked review is a Comment')
    assert.ok(comments(w).length >= 1)
    assert.ok(w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
    w.state.head = 'c3'.padStart(40, '0')
    w.clock.set(w.clock.now() + 30 * MIN)
    const push = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await push.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 1, 'nor is the next a request')
  }

  it('a dismissal made after the ask (finished head) is a new one: the asked review is a Comment, and so is the next', async () => {
    const { w, first } = await standingRequest()
    await first.ask(REQUESTS)
    await askedThenDismissed(w)
  })

  it('a dismissal made after the ask (queued head) is a new one: the asked review is a Comment, and so is the next', async () => {
    const { w } = await standingRequest()
    await (await queuedHead(w, HEAD2)).ask(REQUESTS)
    await askedThenDismissed(w)
  })

  it('the asked review running while the owner dismisses: a Comment, never a request', async () => {
    const { w, first } = await standingRequest()
    await first.ask(REQUESTS)
    const b = await running(w, async () => {
      dismissNow(w)
      await Promise.resolve()
    })
    assert.equal(w.writes.createChangesReview, 1, 'no request')
    assert.ok(comments(w).length >= 1)
    void b
  })

  it('an asked request lands, the process dies before its record, a person dismisses it: the restart settles it as dismissed, and a push is a Comment', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    w.clock.set(w.clock.now() + 24 * 60 * MIN)
    const noticed = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await noticed.start(REQUESTS, 4)
    assert.equal(noticed.store.hasOwnerDismissedRequest('acme/api', 1), true)
    assert.equal(noticed.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    w.clock.set(w.clock.now() + 30 * MIN)
    await killAt(w, 'after-request', REQUESTS, 8, bad)
    const asked = w.reviews.find((r) => r.state === 'CHANGES_REQUESTED')
    assert.ok(asked, 'the asked request landed before the kill')
    asked.state = 'DISMISSED'
    w.clock.set(w.clock.now() + 60 * MIN)
    const restart = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await restart.start(REQUESTS, 8)
    assert.equal(row(restart), null, 'the row is settled')
    assert.equal(
      restart.store.hasOwnerDismissedRequest('acme/api', 1),
      true,
      'a person dismissed it: the block is set',
    )
    assert.ok(
      restart.store
        .listEvents(50)
        .some((e) => e.detail.includes('found its request for changes dismissed')),
    )
    assert.ok(
      !restart.store.listEvents(50).some((e) => e.detail.includes('found no request for changes')),
    )
    assert.ok(!w.sent.some((e) => e.summary?.includes('could not find')))
    const requests = w.writes.createChangesReview
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const push = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await push.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, requests, 'no request by itself after the dismissal')
    assert.ok(comments(w).length >= 1)
  })

  it('the owner dismisses it and asks while a review of a new head is queued, before PRowlet noticed: that review may request', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    const queued = await queuedHead(w, HEAD2)
    const asked = await queued.ask(REQUESTS)
    assert.equal(asked.code, 0, asked.out)
    assert.ok(asked.out.includes('already queued'), asked.out)
    const review = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await review.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 2, 'asked after the dismissal, so it requests')
    assert.equal(row(review)?.state, 'standing')
    assert.equal(row(review)?.headSha, HEAD2)
    assert.ok(!w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
  })

  it('the owner dismisses it and asks while a review of a new head is running, after PRowlet noticed: that review may request', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    w.clock.set(w.clock.now() + 24 * 60 * MIN)
    const noticed = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await noticed.start(REQUESTS, 4)
    assert.equal(noticed.store.hasOwnerDismissedRequest('acme/api', 1), true)
    await queuedHead(w, HEAD2)
    let answer = ''
    const b = await running(w, async () => {
      answer = (await noticed.ask(REQUESTS)).out
    })
    assert.ok(answer.includes('being reviewed now'), answer)
    assert.equal(b.store.hasOwnerDismissedRequest('acme/api', 1), false, 'the ask lifted the block')
    assert.equal(
      w.writes.createChangesReview,
      2,
      'the review that was running, asked for, requests',
    )
    assert.equal(row(b)?.state, 'standing')
  })

  it('the owner dismisses it and asks while a review of a new head is running, before PRowlet noticed: the block is not set against the ask', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    await queuedHead(w, HEAD2)
    const b = await running(w, async () => {
      const answer = (await (await boot(w, { reviewer: bad })).ask(REQUESTS)).out
      assert.ok(answer.includes('being reviewed now'), answer)
    })
    assert.equal(
      b.store.hasOwnerDismissedRequest('acme/api', 1),
      false,
      'noted, then lifted by the ask',
    )
    assert.equal(
      w.writes.createChangesReview,
      2,
      'the review that was running, asked for, requests',
    )
    assert.ok(!w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
  })

  it('the owner approves by hand after it: the request is replaced, so the row is settled and nothing is dismissed', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    const review = w.reviews[0]
    assert.ok(review)
    review.state = 'CHANGES_REQUESTED'
    w.reviews.push({
      id: 9500,
      state: 'APPROVED',
      user: { login: review.user.login },
      body: 'looks fine to me now',
      commit_id: HEAD1,
    })
    const second = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await second.start(REQUESTS, 4)
    assert.equal(row(second), null)
    assert.equal(
      w.writes.dismissReview,
      0,
      'the owner’s own review is theirs: nothing is dismissed',
    )
  })
})

describe('a dismissal PRowlet sent itself', () => {
  async function killedBetweenDismissalAndRow(): Promise<{ w: World; first: Boot }> {
    const w = make()
    const seed = await boot(w, { reviewer: bad })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await boot(w, { reviewer: bad })
    await first.start(REQUESTS, 2)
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
    const killed = await killAt(w, 'after-dismiss', REQUESTS, 2, bad)
    assert.equal(w.reviews[0]?.state, 'DISMISSED', 'PRowlet dismissed it')
    assert.equal(
      killed.store.liveChangeRequest('acme/api', 1)?.state,
      'standing',
      'and died before the row',
    )
    return { w, first: killed }
  }

  it('killed between its dismissal and settling the row: the next pass settles it, and it is not the owner’s dismissal', async () => {
    const { w } = await killedBetweenDismissalAndRow()
    const second = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await second.start(REQUESTS, 6)
    assert.equal(row(second), null, 'settled')
    assert.equal(second.store.hasOwnerDismissedRequest('acme/api', 1), false)
    assert.equal(w.writes.dismissReview, 1, 'dismissed once')
    // a new commit with a new problem: it asks for changes by itself, as before
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const third = await boot(w, {
      reviewer: () => panelReview({ kept: [f9] }),
      advance: () => 6 * MIN,
    })
    await third.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 2)
    assert.ok(!w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
    assert.ok(!w.sent.some((e) => e.summary?.includes('still stands')))
  })

  it('the same new commit after a dismissal by hand is a Comment: the two cases differ only in who dismissed', async () => {
    const { w } = await requestedThenDismissed(REQUESTS)
    const second = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await second.start(REQUESTS, 4)
    w.state.head = HEAD2
    w.clock.set(w.clock.now() + 30 * MIN)
    const third = await boot(w, {
      reviewer: () => panelReview({ kept: [f9] }),
      advance: () => 6 * MIN,
    })
    await third.start(REQUESTS, 8)
    assert.equal(w.writes.createChangesReview, 1)
    assert.ok(w.sent.some((e) => e.summary === REQUEST_DISMISSED_SENTENCE))
  })
})
