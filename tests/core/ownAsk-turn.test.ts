// The owner's own ask through a whole turn: `prowlet review` after a review of their own, then `prowlet start`.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { APPROVE, HEAD1, MIN, POST, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
import { OWNER } from '../fixtures/github.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

let folder: string
let w: World
beforeEach(() => {
  folder = newFolder()
  w = world(folder)
})
afterEach(() => {
  for (const store of w.opened) store.close()
  rmSync(folder, { recursive: true, force: true })
})

/** PRowlet comments, then the owner reviews by hand. */
async function commentedThenByHand() {
  // GitHub's clock is the Mac's here; the ask counts only when GitHub says what time it is
  w.gh.date = () => w.clock.now()
  const first = await boot(w, { reviewer: () => panelReview({ kept: [finding('f1')] }) })
  first.store.pinRepository('acme/api', '5001', T0)
  enqueue(first.store)
  await first.start(POST, 2)
  assert.equal(w.count('COMMENTED'), 1)
  w.reviews.push({
    id: 8000,
    state: 'COMMENTED',
    user: { login: OWNER },
    body: 'by hand',
    commit_id: HEAD1,
  })
  w.clock.set(w.clock.now() + 5 * MIN)
  return first
}

describe('a turn of a review the owner asked for', () => {
  it('approves after their own review', async () => {
    const first = await commentedThenByHand()
    await first.ask(APPROVE)
    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 3)
    assert.equal(w.count('APPROVED'), 1)
  })

  it('a review queued again by something else only comments', async () => {
    const first = await commentedThenByHand()
    assert.equal(first.store.requestReview('acme/api', 1, w.clock.now()), 'again')
    const second = await boot(w, { reviewer: () => panelReview({}) })
    await second.start(APPROVE, 3)
    assert.equal(w.count('APPROVED'), 0)
    assert.equal(w.count('COMMENTED'), 3)
  })
})
