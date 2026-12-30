// `prowlet review` on the owner's own pull request, through a whole turn: the command makes the job, `prowlet start`
// reviews it, and what reaches GitHub follows `own_pull_requests`.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { APPROVE, HEAD1, HEAD2, boot, newFolder, world } from '../crashRig.js'
import type { BootOptions, World } from '../crashRig.js'
import { json } from '../fake-github.js'
import { OWNER, pullJson, searchJson } from '../fixtures/github.js'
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

const blocking = () => panelReview({ kept: [finding('f1', { severity: 'blocker' })] })
/** A repository that approves and posts, with what it says about the owner's own pull requests. */
const config = (key: string): string =>
  key === '' ? APPROVE : `${APPROVE}own_pull_requests = "${key}"\n`

async function reviewed(key: string, reviewer: BootOptions['reviewer'] = blocking) {
  w.state.author = OWNER
  const first = await boot(w, { reviewer })
  // one pass so the signed-in login is known
  await first.start(config(key), 1)
  const asked = await first.ask(config(key))
  const second = await boot(w, { reviewer })
  await second.start(config(key), 2)
  return { asked, second }
}

describe('a review the owner asked for on their own pull request', () => {
  for (const key of ['', 'off', 'private']) {
    it(`stays private with ${key === '' ? 'no key' : `"${key}"`}`, async () => {
      const { asked, second } = await reviewed(key)
      assert.equal(asked.code, 0, asked.out)
      assert.match(asked.out, /queued acme\/api#1/)
      assert.equal(w.state.reviewerRuns, 1)
      assert.deepEqual(Object.values(w.writes), [0, 0, 0, 0, 0])
      assert.ok(second.store.getLatestReviewRecord('acme/api', 1) !== undefined)
      assert.deepEqual(
        w.sent.map((event) => event.kind),
        ['needs_you'],
      )
    })
  }

  it('tells the reviewer that no approval can come of it, on a repository that approves', async () => {
    const told: (boolean | undefined)[] = []
    await reviewed('post', (given) => {
      told.push(given.approvingRepository)
      return blocking()
    })
    assert.deepEqual(told, [false])
  })

  it('is one Comment with "post", on a repository that approves', async () => {
    const { asked } = await reviewed('post')
    assert.equal(asked.code, 0, asked.out)
    assert.equal(w.writes.createCommentReview, 1)
    assert.equal(
      Object.values(w.writes).reduce((a, b) => a + b, 0),
      1,
    )
  })

  it('is still reviewed when a commit lands before its turn', async () => {
    w.state.author = OWNER
    const first = await boot(w, { reviewer: blocking })
    await first.start(config('private'), 1)
    await first.ask(config('private'))
    w.state.head = HEAD2
    const second = await boot(w, { reviewer: blocking })
    await second.start(config('private'), 4)
    assert.equal(w.state.reviewerRuns, 1)
    assert.equal(second.store.getLatestReviewRecord('acme/api', 1)?.headSha, HEAD2)
  })

  for (const key of ['private', 'post']) {
    it(`is followed by one review of new commits, told what the first one found (${key})`, async () => {
      w.state.author = OWNER
      const asked: string[][] = []
      const reviewer: BootOptions['reviewer'] = ({ earlier }) => {
        asked.push(earlier.map((e) => e.title))
        return blocking()
      }
      const first = await boot(w, { reviewer })
      await first.start(config(key), 1)
      await first.ask(config(key))
      const second = await boot(w, { reviewer })
      await second.start(config(key), 2)
      w.state.head = HEAD2
      const third = await boot(w, { reviewer })
      await third.start(config(key), 30)
      assert.equal(w.state.reviewerRuns, 2)
      assert.equal(third.store.getLatestReviewRecord('acme/api', 1)?.headSha, HEAD2)
      assert.deepEqual(asked[0], [])
      assert.equal(asked[1]?.length, 1, 'the earlier finding is checked')
      assert.equal(w.writes.createCommentReview, key === 'post' ? 2 : 0)
      assert.equal(
        Object.values(w.writes).reduce((a, b) => a + b, 0),
        key === 'post' ? 2 : 0,
      )
    })
  }

  it('is still nothing for a pull request nobody asked about', async () => {
    w.state.author = 'sam-author'
    const first = await boot(w, { reviewer: blocking })
    await first.start(config('private'), 1)
    const asked = await first.ask(config('private'))
    assert.equal(asked.code, 1)
  })
})

describe('a review of a pull request a bot opened, on a repository that approves', () => {
  for (const [who, author] of [
    ['a bot', { author: 'dependabot[bot]' }],
    ['a member', { author: 'sam-author', association: 'MEMBER' }],
  ] as const) {
    it(`goes the same way for ${who}: the reviewer is told an approval can come of it`, async () => {
      w.gh.on('/search/issues', json(200, searchJson([{ number: 1 }])))
      w.gh.on(
        '/repos/acme/api/pulls/1$',
        json(200, pullJson({ number: 1, head: HEAD1, users: [OWNER], ...author })),
      )
      const told: (boolean | undefined)[] = []
      const reviewer: BootOptions['reviewer'] = (given) => {
        told.push(given.approvingRepository)
        return panelReview({ kept: [] })
      }
      const first = await boot(w, { reviewer })
      await first.start(APPROVE, 1)
      const asked = await first.ask(APPROVE)
      assert.equal(asked.code, 0, asked.out)
      const second = await boot(w, { reviewer })
      await second.start(APPROVE, 2)
      assert.deepEqual(told, [true])
      // this world lacks what an approval needs beside the author, so both end as a Comment
      assert.deepEqual([w.writes.createApprovalReview, w.writes.createCommentReview], [0, 1])
    })
  }
})
