// `prowlet start` end to end with a request for changes of PRowlet's own standing: the ledger reaches the publish step,
// so a clean review that would have been approved goes out as a Comment, and the request is neither touched nor
// dismissed by that review. Nothing here can make a request: the row is put in through the store's own method.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { APPROVE, HEAD1, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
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

describe('a review while a request of PRowlet’s own stands', () => {
  async function run(withRequest: boolean) {
    const w = world(folder)
    worlds.push(w)
    const seed = await boot(w, { reviewer: () => panelReview({}) })
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    if (withRequest) {
      // a request written by an earlier job (the number is only a key), at the head the pull request is at now
      assert.equal(
        seed.store.logChangeRequest({
          jobId: 9999,
          repo: 'acme/api',
          number: 1,
          headSha: HEAD1,
          repositoryId: '5001',
          now: T0,
        }),
        'logged',
      )
      seed.store.recordChangeRequest(9999, 7001, T0)
    }
    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 2)
    return { w, second }
  }

  it('goes out as a Comment that says why, with no approval, and the request still stands', async () => {
    const { w, second } = await run(true)
    assert.equal(w.writes.createApprovalReview, 0)
    assert.equal(w.writes.createCommentReview, 1)
    assert.equal(
      w.writes.dismissReview,
      0,
      'a review that did not show the problems gone dismisses nothing',
    )
    const body = w.reviews.at(-1)?.body ?? ''
    assert.ok(body.includes(NOT_APPROVED_SENTENCES.request_standing), body)
    assert.equal(second.store.liveChangeRequest('acme/api', 1)?.reviewId, 7001)
    assert.equal(
      second.store.listApprovalHolds(null, T0 + 86_400_000).length,
      1,
      'the approval waits as a hold',
    )
  })

  it('the same review with no request standing is approved as before', async () => {
    const { w } = await run(false)
    assert.equal(w.writes.createApprovalReview, 1)
    assert.equal(w.writes.createCommentReview, 0)
  })
})
