// A request for changes whose problems are fixed over several pushes, end to end over the crash rig: a real SQLite file, a
// scripted GitHub that remembers its reviews, and a fake reviewer that answers the follow-up check the way the real one does
// (asked about exactly the earlier findings PRowlet hands it, citing a fix for each one that is gone). The request is taken
// back when the last problem it rests on is fixed, however many pushes that takes, and never on a review that cannot be
// relied on.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { fingerprintOf } from '../../src/core/earlierFindings.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { PullDetail } from '../../src/core/pullDetail.js'
import { reviewLine } from '../../src/core/pullStory.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { nodeHistory } from '../../src/ports/history.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { MIN, REQUESTS, T0, boot, enqueue, killAt, newFolder, world } from '../crashRig.js'
import type { Boot, EarlierAsked, World } from '../crashRig.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

const APPROVES = `${REQUESTS}approve = true\naccept_stale_approval = true\n`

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

const f1 = finding('f1', { severity: 'blocker', path: 'src/a.ts', line: 11 })
const f2 = finding('f2', { severity: 'blocker', path: 'src/b.ts', line: 5 })
const f9 = finding('f9', { severity: 'blocker', path: 'src/c.ts', line: 7 })
type Found = ReturnType<typeof finding>
const keyOf = (f: Found): string => fingerprintOf(f.path, f.category, f.title)

/** A follow-up review as the real one answers it: still the findings in `still`, a cited fix for every other one it is asked about. */
const follow =
  (still: Found[], extra: { steered?: boolean } = {}) =>
  (given: { earlier: EarlierAsked[] }) => {
    const titles = new Set(still.map((f) => f.title))
    return panelReview({
      kept: still,
      earlier: {
        entries: given.earlier.map((e) =>
          titles.has(e.title)
            ? {
                key: e.key,
                title: e.title,
                path: e.path,
                severity: 'blocker' as const,
                status: 'still' as const,
                cited: '',
              }
            : {
                key: e.key,
                title: e.title,
                path: e.path,
                severity: 'blocker' as const,
                status: 'fixed' as const,
                cited: `${e.path}:1`,
              },
        ),
      },
      lenses: ['correctness', 'intent', 'followup' as never],
      ...(extra.steered === true ? { forbiddenRefused: 1 } : {}),
    })
  }

class Life {
  readonly w: World
  b!: Boot
  private pushes = 0

  constructor(private readonly config: string) {
    this.w = world(folder)
    worlds.push(this.w)
  }

  /** The first review: it lists `first`, and the request goes out. */
  async begin(first: Found[]): Promise<void> {
    const both = () => panelReview({ kept: first })
    const seed = await boot(this.w, { reviewer: both })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    this.b = await boot(this.w, { reviewer: both })
    await this.b.start(this.config, 2)
  }

  /** The first review's request reaches GitHub and the service dies before anything more is stored; then it starts again. */
  async beginCut(first: Found[]): Promise<void> {
    await this.die(first)
    this.b = await boot(this.w, { reviewer: () => panelReview({ kept: first }) })
    await this.b.start(this.config, 4)
  }

  /** The same, up to the death: the service is down and nothing has read GitHub since. */
  async die(first: Found[]): Promise<void> {
    const both = () => panelReview({ kept: first })
    const seed = await boot(this.w, { reviewer: both })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    await killAt(this.w, 'after-request', this.config, 1, both)
    this.b = await boot(this.w, { reviewer: both })
  }

  /** A push, and the follow-up review of it. */
  async push(review: ReturnType<typeof follow>): Promise<void> {
    this.pushes++
    this.w.state.head = `c${this.pushes}`.padStart(40, '0')
    this.w.clock.set(this.w.clock.now() + 60 * MIN)
    this.b = await boot(this.w, { reviewer: review, advance: () => 6 * MIN })
    await this.b.start(this.config, 12)
  }

  /** Quiet passes: a standing request that nothing takes back stays. */
  async later(hours: number): Promise<void> {
    this.b = await boot(this.w, { reviewer: follow([]), advance: () => 60 * MIN })
    await this.b.start(this.config, hours)
  }

  get row(): ReturnType<WatchStore['liveChangeRequest']> {
    return this.b.store.liveChangeRequest('acme/api', 1)
  }

  /** The one review record kept, and what the pull request page reads from it. */
  get kept(): { record: ReturnType<WatchStore['listReviewRecords']>[number]; detail: PullDetail } {
    const records = this.b.store.listReviewRecords('acme/api', 1)
    assert.equal(records.length, 1)
    const record = records[0]!
    const detail = pullDetail({ record, usage: [] })
    assert.ok(detail)
    return { record, detail }
  }

  get states(): string[] {
    return this.w.reviews.map((r) => r.state)
  }
}

const rests = (...found: Found[]): string[] => found.map(keyOf).sort()

describe('the review record around the request write', () => {
  it('the finished review’s record replaces the one kept before the request', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1])
    const { record } = life.kept
    assert.equal(record.coverage.requestIntent, undefined)
    assert.equal(record.postedKind, 'changes_requested')
    assert.equal(record.reviewId, life.row?.reviewId)
  })

  it('a request found standing after the death is not described as not posted', async () => {
    const life = new Life(APPROVES)
    await life.beginCut([f1])
    assert.equal(life.row?.state, 'standing')
    const { record, detail } = life.kept
    assert.equal(record.postedKind, 'changes_requested')
    assert.equal(record.reviewId, life.row?.reviewId)
    assert.equal(detail.forAuthor, null)
    assert.equal(reviewLine(detail, false, null), 'Requested changes with 1 finding')
  })

  it('before GitHub has been read again, the record does not say the request was not posted', async () => {
    const life = new Life(APPROVES)
    await life.die([f1])
    assert.equal(life.row?.state, 'writing')
    const { detail } = life.kept
    assert.equal(detail.requestUnconfirmed, true)
    assert.equal(detail.forAuthor, null)
    assert.match(reviewLine(detail, false, null), /^May have requested changes/)
  })
})

describe('a request given up as lost and then found', () => {
  it('the record kept before it says it was requested', async () => {
    const life = new Life(APPROVES)
    await life.die([f1])
    const { jobId } = life.row!
    assert.ok(life.b.store.settleChangeRequest(jobId, 'not_found', T0))
    assert.ok(life.b.store.adoptLostChangeRequest(jobId, 9000, T0))
    assert.equal(life.kept.record.postedKind, 'changes_requested')
    assert.equal(life.kept.record.reviewId, 9000)
  })
})

describe('a request whose problems are fixed over several pushes', () => {
  it('the service died just after the request was sent: a later fix still takes it back', async () => {
    const life = new Life(APPROVES)
    await life.beginCut([f1])
    assert.equal(life.row?.state, 'standing')
    await life.push(follow([]))
    assert.equal(life.row, null, 'the row is settled')
    assert.equal(life.w.writes.dismissReview, 1)
    assert.equal(life.w.writes.createChangesReview, 1)
  })

  it('f1 fixed, then f2: the request stands in between and is taken back with the last one', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1, f2])
    assert.deepEqual([...(life.row?.findingKeys ?? [])].sort(), rests(f1, f2))
    await life.push(follow([f2]))
    assert.equal(life.row?.state, 'standing')
    assert.deepEqual(life.row?.fixedKeys, rests(f1))
    assert.equal(life.w.writes.dismissReview, 0)
    await life.push(follow([]))
    assert.equal(life.row, null, 'the row is settled')
    assert.equal(life.w.writes.dismissReview, 1)
    assert.equal(life.w.writes.createChangesReview, 1, 'never made twice')
    assert.equal(life.w.writes.createApprovalReview, 1, 'the approval follows in the same review')
    assert.equal(life.states[0], 'DISMISSED')
  })

  it('f1 fixed while f9 is added, then f9 fixed: the request is taken back, not kept for f1', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1])
    await life.push(follow([f9]))
    assert.equal(life.row?.state, 'standing', 'f9 still asks for changes')
    assert.deepEqual(life.row?.fixedKeys, rests(f1))
    assert.equal(life.w.writes.dismissReview, 0)
    // the passes between reviews decide by the same rule as the review did
    await life.later(8)
    assert.equal(life.row?.state, 'standing')
    assert.equal(life.w.writes.dismissReview, 0)
    assert.equal(life.states[0], 'CHANGES_REQUESTED')
    await life.push(follow([]))
    assert.equal(life.row, null)
    assert.equal(life.w.writes.dismissReview, 1)
    assert.equal(life.w.writes.createChangesReview, 1)
    assert.equal(life.w.writes.createApprovalReview, 1)
  })

  it('closed without merging and reopened at the same commit: the request still stands and nothing new is posted', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1])
    const real = life.w.http.get
    let closed = true
    life.w.http.get = async (path, options) => {
      const res = await real(path, options)
      if (!closed || !/\/repos\/acme\/api\/pulls\/1(\?|$)/.test(path)) return res
      return { ...res, body: { ...(res.body as object), state: 'closed', merged: false } }
    }
    await life.later(4)
    assert.equal(
      life.b.store.pullSince('acme/api', 1).seen?.state,
      'closed',
      'the pass saw it closed',
    )
    assert.equal(life.row?.state, 'standing')
    closed = false
    await life.later(4)
    assert.equal(life.row?.state, 'standing')
    assert.deepEqual(life.states, ['CHANGES_REQUESTED'])
    assert.equal(life.w.writes.dismissReview, 0)
  })

  it('f1 fixed, back again, then fixed: a problem that is shown again is open again', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1, f2])
    await life.push(follow([f2]))
    assert.deepEqual(life.row?.fixedKeys, rests(f1))
    await life.push(follow([f1, f2]))
    assert.deepEqual(life.row?.fixedKeys, [], 'f1 left the list when it was found again')
    await life.push(follow([f1]))
    assert.deepEqual(life.row?.fixedKeys, rests(f2))
    assert.equal(life.w.writes.dismissReview, 0, 'f1 is still there')
    await life.push(follow([]))
    assert.equal(life.row, null)
    assert.equal(life.w.writes.dismissReview, 1)
    assert.equal(life.w.writes.createApprovalReview, 1)
  })

  it('a steered review handed to the owner between two good ones adds nothing', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1, f2])
    await life.push(follow([f2]))
    assert.deepEqual(life.row?.fixedKeys, rests(f1))
    // this review says f2 is fixed, but it carries something a safety scan stops: it is handed to the owner unread
    await life.push(follow([], { steered: true }))
    assert.deepEqual(life.row?.fixedKeys, rests(f1), 'nothing was added from it')
    assert.equal(life.w.writes.dismissReview, 0)
    // the review after it is not asked about f2 any more, and its silence is no answer
    await life.push(follow([]))
    assert.equal(life.row?.state, 'standing')
    assert.equal(life.w.writes.dismissReview, 0)
    assert.equal(life.w.writes.createApprovalReview, 0)
  })

  it('a Comment that fails between two pushes: what its follow-up answered fixed is kept, and the last push takes the request back', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1, f2])
    const post = life.w.writer.createCommentReview.bind(life.w.writer)
    let failures = 1
    life.w.writer.createCommentReview = async (input) => {
      if (failures > 0) {
        failures--
        life.w.writes.createCommentReview++
        return { ok: false, kind: 'server', status: 502, message: 'x' } as never
      }
      return post(input)
    }
    // f1 is answered fixed, f2 still stands, and the Comment is not written
    await life.push(follow([f2]))
    assert.equal(failures, 0, 'the Comment was tried and failed')
    assert.deepEqual(life.row?.fixedKeys, rests(f1), 'the fixed key is kept all the same')
    // the next review is asked only about f2; f1 is not asked about again
    await life.push(follow([]))
    assert.equal(life.row, null, 'taken back with the push that fixes the last problem')
    assert.equal(life.w.writes.dismissReview, 1)
    assert.equal(life.w.writes.createChangesReview, 1)
    assert.equal(life.states[0], 'DISMISSED')
  })

  it('three problems over three pushes with a reset between: the request is taken back with the last', async () => {
    const life = new Life(APPROVES)
    await life.begin([f1, f2, f9])
    await life.push(follow([f2, f9]))
    assert.deepEqual(life.row?.fixedKeys, rests(f1))
    // `prowlet reset`: the history moves aside and the live row, with what it knows, is carried over
    for (const store of life.w.opened as WatchStore[]) store.close()
    const paths = { folder, state: join(folder, 'state.db'), log: join(folder, 'prowlet.log') }
    const history = nodeHistory(paths)
    const old = await history.readOld(() => [])
    assert.equal(old.kind, 'read')
    await history.moveAside('reset')
    ;(await openWatchStore(paths.state)).close()
    if (old.kind === 'read') await history.carryOver(old.carry)
    await life.push(follow([f9]))
    assert.equal(life.row?.state, 'standing')
    assert.equal(life.w.writes.dismissReview, 0)
    await life.push(follow([]))
    assert.equal(life.row, null)
    assert.equal(life.w.writes.dismissReview, 1)
    assert.equal(life.w.writes.createChangesReview, 1)
    assert.equal(life.w.writes.createApprovalReview, 1)
  })
})
