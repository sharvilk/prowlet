// A base branch rule PRowlet cannot judge, through whole turns of `prowlet start`: the review that was not read
// again because of it leaves no held approval, so nothing approves its commit once the rule is gone.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { PanelReviewResult } from '../../src/core/panel.js'
import { APPROVE, MIN, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
import { json } from '../fake-github.js'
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

const rules = (...types: string[]): void => {
  w.gh.on(
    '/repos/acme/api/rules/branches/main',
    json(
      200,
      types.map((type) => ({ type })),
    ),
  )
}

/** One review with the rule on, then turns long after it is gone. */
async function ruledThenFree(result: PanelReviewResult) {
  rules('code_scanning')
  const first = await boot(w, { reviewer: () => result })
  first.store.pinRepository('acme/api', '5001', w.clock.now())
  enqueue(first.store)
  await first.start(APPROVE, 2)
  assert.equal(w.count('COMMENTED'), 1)
  assert.equal(w.count('APPROVED'), 0)
  rules()
  w.clock.set(w.clock.now() + 60 * MIN)
  const second = await boot(w, { reviewer: () => result })
  await second.start(APPROVE, 6)
}

describe('a rule PRowlet cannot judge that is later removed', () => {
  it('approves nothing after a review that was not read again', async () => {
    const clean = panelReview({})
    assert.ok(clean.ok)
    // what the panel hands back when asking whether it would be approved said no
    await ruledThenFree({ ...clean, panel: { ...clean.panel, deepTrace: 'not_run' } })
    assert.equal(w.count('APPROVED'), 0)
  })

  it('the control: a review that was read deeply enough waits and is approved', async () => {
    await ruledThenFree(panelReview({}))
    assert.equal(w.count('APPROVED'), 1)
  })
})
