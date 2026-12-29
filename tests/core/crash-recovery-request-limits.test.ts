// GitHub limits the writes of a request for changes and of the Comment that replaces it (the crash rig: a real SQLite file
// and a scripted GitHub). Nothing is lost: the text PRowlet tried to send is kept in the review record across a restart, and
// the owner is told where to read it.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { WatchStore } from '../../src/core/watch-ports.js'
import { MIN, REQUESTS, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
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

const f1 = finding('f1', { severity: 'blocker', path: 'src/a.ts', line: 11 })
const bad = () => panelReview({ kept: [f1] })
const LIMITED = { ok: false, kind: 'rate_limited', status: 429, retryAfterMs: 60_000, message: 'x' }

describe('GitHub limits the writes', () => {
  it('the request and the Comment both limited: after a restart the text is still in the record and the owner was told where to read it', async () => {
    const w = world(folder)
    worlds.push(w)
    w.writer.createChangesReview = (): Promise<never> => {
      w.writes.createChangesReview++
      return Promise.resolve(LIMITED as never)
    }
    w.writer.createCommentReview = (): Promise<never> => {
      w.writes.createCommentReview++
      return Promise.resolve(LIMITED as never)
    }
    const seed = await boot(w, { reviewer: bad })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await boot(w, { reviewer: bad })
    await first.start(REQUESTS, 2)
    assert.deepEqual(w.reviews, [], 'nothing reached GitHub')
    const later = await boot(w, { reviewer: bad, advance: () => 30 * MIN })
    await later.start(REQUESTS, 6)
    const record = later.store.getLatestReviewRecord('acme/api', 1)
    assert.match(
      record?.draftText ?? '',
      /One fix before this merges\n[\s\S]*\n1\. title f1: /,
      'the text survived the restart',
    )
    assert.ok(
      w.sent.some(
        (e) =>
          e.summary ===
          "PRowlet could not post this review: GitHub was limiting writes. Its findings are on this pull request's page in the window (`prowlet open`); post them or review the pull request yourself.",
      ),
      JSON.stringify(w.sent.map((e) => e.summary)),
    )
  })
})

describe('a pull request with more reviews than PRowlet reads', () => {
  const SENTENCE =
    'PRowlet does not request changes on a pull request with 500 reviews or more: it cannot read them all.'

  it('the owner is told once that no request is made on it; every review is an ordinary Comment', async () => {
    const w = world(folder)
    worlds.push(w)
    for (let i = 1; i <= 500; i++) {
      w.reviews.push({
        id: i,
        state: 'DISMISSED',
        user: { login: 'someone' },
        body: 'a comment',
        commit_id: 'c0'.padStart(40, '0'),
      })
    }
    const seed = await boot(w, { reviewer: bad })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await boot(w, { reviewer: bad })
    await first.start(REQUESTS, 2)
    assert.equal(w.writes.createChangesReview, 0, 'no request is made')
    assert.equal(w.writes.createCommentReview, 1)
    assert.equal(w.sent.filter((e) => e.summary === SENTENCE).length, 1, 'told once')
    w.state.head = 'c1'.padStart(40, '0')
    w.clock.set(w.clock.now() + 60 * MIN)
    const second = await boot(w, { reviewer: bad, advance: () => 6 * MIN })
    await second.start(REQUESTS, 12)
    assert.equal(w.writes.createChangesReview, 0)
    assert.equal(w.writes.createCommentReview, 2, 'the second review is a Comment too')
    assert.equal(w.sent.filter((e) => e.summary === SENTENCE).length, 1, 'not told again')
  })
})
