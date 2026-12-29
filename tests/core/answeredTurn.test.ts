// An answered point through whole turns of `prowlet start`: the second review of a commit posts no comment for what the
// author answered, nothing a model is given holds the answer, and a held request reserve leaves the review as it was.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { CreatePendingReview } from '../../src/core/review-writer-types.js'
import { MIN, POST, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
import { json } from '../fake-github.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'
import { OWNER, pullJson } from '../fixtures/github.js'

const REPLY = 'ON-PURPOSE-the-bank-retries-for-us'
const COMMENTS = '/repos/acme/api/pulls/1/comments'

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

const small = finding('k1', { severity: 'minor', mustFix: FOLLOWS })

/** The thread under the comment the first review posted, as GitHub would list it. */
const threads = () => {
  const root = w.reviews[0]!
  const comment = {
    id: 500,
    pull_request_review_id: root.id,
    path: small.path,
    body: `🟡 **${small.title}**\nThis can wait.`,
    user: { login: OWNER, type: 'User' },
    author_association: 'OWNER',
    created_at: '2026-11-25T21:00:00Z',
  }
  return json(200, [
    {
      ...comment,
      id: 501,
      in_reply_to_id: 500,
      pull_request_review_id: root.id + 1,
      body: REPLY,
      user: { login: 'sam', type: 'User' },
      author_association: 'MEMBER',
    },
    comment,
  ])
}

/** Two reviews of one commit: the second is asked for after the first was posted and answered. */
async function twice(config: string, secondReview: () => void) {
  const order: string[] = []
  const given: string[] = []
  const bodies: CreatePendingReview[] = []
  const post = w.writer.createCommentReview.bind(w.writer)
  w.writer.createCommentReview = (input) => {
    bodies.push(input)
    return post(input)
  }
  let runs = 0
  const reviewer = (options: unknown) => {
    runs++
    given.push(JSON.stringify(options))
    order.push('passes')
    if (runs === 2) secondReview()
    return panelReview({ kept: [small] })
  }
  const first = await boot(w, { reviewer })
  enqueue(first.store)
  await first.start(config, 2)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0]!.comments.length, 1)
  w.gh.on(COMMENTS, () => {
    order.push('threads')
    return threads()
  })
  w.clock.set(w.clock.now() + 10 * MIN)
  const second = await boot(w, { reviewer })
  await second.ask(config)
  await second.start(config, 3)
  return { store: second.store, order, given, bodies }
}

describe('a second review after an answer', () => {
  it('posts no comment for the answered point, and nothing the passes are given holds the answer', async () => {
    const { store, order, given, bodies } = await twice(POST, () => undefined)
    assert.equal(bodies.length, 2)
    assert.deepEqual(bodies[1]!.comments, [])
    assert.match(
      bodies[1]!.body,
      /Answered before in \[this thread\]\(https:\/\/github\.com\/acme\/api\/pull\/1#discussion_r500\)/,
    )
    // the threads are read once, after the passes, and nothing a pass is built from holds a reply
    assert.deepEqual(order, ['passes', 'passes', 'threads'])
    assert.equal(w.gh.paths(COMMENTS).length, 1)
    assert.ok(!given.join('').includes(REPLY))
    const record = store.getLatestReviewRecord('acme/api', 1)!
    assert.deepEqual(
      record.findings.map((one) => one.answered),
      [true],
    )
    const everything =
      JSON.stringify(store.listPullNotifications('acme/api', 1, 10)) + record.findingsText
    assert.ok(!everything.includes(REPLY))
    assert.ok(!JSON.stringify(record).includes(REPLY))
  })

  it('posts every comment, and says so once, while the request reserve holds', async () => {
    const held = `${POST}[limits]\nreserve_requests = 100\n`
    const { store, bodies } = await twice(held, () => {
      w.gh.on('/repos/acme/api/pulls/1$', () => ({
        status: 200,
        headers: {
          'x-ratelimit-resource': 'core',
          'x-ratelimit-remaining': '5',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-reset': String(Math.floor(T0 / 1000) + 3600),
        },
        body: pullJson({ number: 1, head: w.state.head, users: [OWNER] }),
      }))
    })
    assert.equal(w.gh.paths(COMMENTS).length, 0, 'the read the reserve guards was not sent')
    assert.equal(bodies.length, 2)
    assert.equal(bodies[1]!.comments.length, 1)
    assert.ok(!bodies[1]!.body.includes('Answered before'))
    const said = store
      .listEvents(100)
      .filter((event) => event.detail?.includes('could not all be read') === true)
    assert.equal(said.length, 1)
    assert.ok(!said[0]!.detail!.includes('sam'))
  })
})
