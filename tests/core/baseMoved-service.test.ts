// A pull request moved to another base branch, through the whole service: a real state database, the scripted GitHub of
// the crash rig and a fresh process for each step. What the review against the new base found is what every later
// decision reads, and an approval that ended because the base moved leaves the pull request reviewable.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { PanelReviewResult } from '../../src/core/panel.js'
import { APPROVE, DAY, boot, newFolder, world } from '../crashRig.js'
import type { BootOptions, World } from '../crashRig.js'
import { json } from '../fake-github.js'
import { finding } from '../findingFixtures.js'
import { OWNER, pullJson, searchJson, sha } from '../fixtures/github.js'
import { panelReview } from '../panelFixtures.js'

const REPO = 'acme/api'
const BLOCKER = (): ReturnType<typeof finding> => finding('b1', { severity: 'blocker' })
const KEY = (): string => {
  const f = BLOCKER()
  return `${f.path}|${f.category}|${f.title}`.toLowerCase()
}
const config = (quiet: number): string =>
  `${APPROVE}[rereview]\non_new_commits = true\nquiet_minutes = ${quiet}\n`

type Outside = { base: string; requested: boolean; checks: 'none' | 'running'; updated: number }

let w: World
let outside: Outside
let folder: string
/** The base branch each review of this test read against. */
let read: string[]
/** The titles of the earlier findings each review was given. */
let earlier: string[][]
let review: () => PanelReviewResult

beforeEach(() => {
  folder = newFolder()
  w = world(folder)
  outside = { base: 'main', requested: false, checks: 'none', updated: 0 }
  read = []
  earlier = []
  review = () => panelReview({})
  script()
})
afterEach(() => {
  for (const store of w.opened) store.close()
  rmSync(folder, { recursive: true, force: true })
})

const touch = (): number => ++outside.updated
const retarget = (base: string): void => void ((outside.base = base), touch())
const ask = (): void => void ((outside.requested = true), touch())
const push = (head: string): void => void ((w.state.head = head), touch())
const updatedAt = (): string =>
  new Date(Date.parse('2026-11-25T21:00:00Z') + outside.updated * 1000).toISOString()

function script(): void {
  w.gh.on('/repos/acme/api/rules/branches/', json(200, []))
  w.gh.on('/repos/acme/api/branches/', json(404, { message: 'Branch not protected' }))
  w.gh.on('/search/issues', (path) =>
    json(
      200,
      searchJson(
        outside.requested && path.includes('review-requested')
          ? [{ number: 1, updatedAt: updatedAt() }]
          : [],
      ),
    ),
  )
  w.gh.on('/repos/acme/api/commits/', (path) => {
    if (!path.includes('/check-runs')) {
      return json(200, { state: 'pending', statuses: [], total_count: 0 })
    }
    const running = { id: 1, name: 'ci', status: 'in_progress', conclusion: null }
    return outside.checks === 'running'
      ? json(200, { total_count: 1, check_runs: [running] })
      : json(200, { total_count: 0, check_runs: [] })
  })
  w.gh.on('/repos/acme/api/pulls/1', (path) => {
    if (path.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
    const single = /\/reviews\/(\d+)/.exec(path)
    if (single !== null) {
      const found = w.reviews.find((r) => r.id === Number(single[1]))
      return found === undefined ? json(404, { message: 'Not Found' }) : json(200, found)
    }
    if (path.includes('/reviews')) {
      return json(
        200,
        w.reviews.map((r) => ({ ...r, submitted_at: updatedAt() })),
      )
    }
    return json(200, {
      ...(pullJson({
        number: 1,
        head: w.state.head,
        base: sha(outside.base.length),
        baseRef: outside.base,
        users: outside.requested ? [OWNER] : [],
      }) as object),
      mergeable: true,
      mergeable_state: 'clean',
      updated_at: updatedAt(),
    })
  })
  for (const name of ['createCommentReview', 'createApprovalReview'] as const) {
    const write = w.writer[name].bind(w.writer)
    w.writer[name] = (input) => {
      // a posted review takes the owner off the requested reviewers
      outside.requested = false
      touch()
      return write(input)
    }
  }
}

const options: BootOptions = {
  reviewer: (given) => {
    earlier.push(given.earlier.map((e) => e.title))
    read.push(outside.base)
    return review()
  },
}

/** A fresh process that runs for `sleeps` sleeps. */
async function run(sleeps: number, quiet = 0) {
  const process = await boot(w, options)
  await process.start(config(quiet), sleeps)
  return process
}

const approvals = (): number => w.writes.createApprovalReview
const standing = (): number => w.count('APPROVED')

/** Approved on `main`. */
async function approvedOnMain(quiet = 0): Promise<void> {
  await run(2, quiet)
  ask()
  await run(quiet === 0 ? 12 : 45, quiet)
  assert.deepEqual([approvals(), standing()], [1, 1])
}

describe('the review against a new base is the newest review', () => {
  it('holds by its own findings: a dismissal undone while checks ran is never approved over', async () => {
    await approvedOnMain()
    retarget('release')
    outside.checks = 'running'
    review = () => panelReview({ dismissed: [{ finding: BLOCKER(), at: w.clock.now() }] })
    const process = await boot(w, {
      reviewer: (given) => {
        process.store.dismissFinding({
          repo: REPO,
          number: 1,
          fingerprint: KEY(),
          title: BLOCKER().title,
          reason: 'by design',
          severity: 'blocker',
          security: false,
          headSha: w.state.head,
          now: w.clock.now(),
        })
        return options.reviewer!(given)
      },
    })
    await process.start(config(0), 25)
    assert.deepEqual(read, ['main', 'release'])
    assert.equal(process.store.listOpenApprovalHolds(REPO, 1).length, 1, 'held for the checks')
    assert.equal(process.store.getLatestReviewRecord(REPO, 1)?.baseSha, sha('release'.length))

    assert.equal(process.store.revokeDismissal(REPO, 1, KEY(), w.clock.now()), true)
    outside.checks = 'none'
    await run(25)
    assert.deepEqual([approvals(), standing()], [1, 0])
  })

  it('is what the next review after a push is asked about', async () => {
    await approvedOnMain()
    retarget('release')
    review = () => panelReview({ kept: [BLOCKER()] })
    await run(30)
    review = () => panelReview({})
    push(sha(0x7777))
    await run(30)
    assert.deepEqual(read, ['main', 'release', 'release'])
    assert.deepEqual(earlier[2], [BLOCKER().title])
  })
})

describe('an approval that ended because the base moved', () => {
  /** Approved on `main`, moved to `release`, the approval dismissed, moved back before the quiet period ended. */
  async function movedAndBack(): Promise<void> {
    await approvedOnMain(30)
    retarget('release')
    await run(5, 30)
    assert.equal(standing(), 0)
    retarget('main')
  }

  it('is followed by one review of the base the pull request has once quiet, also the first one', async () => {
    await movedAndBack()
    await run(90, 30)
    assert.deepEqual(read, ['main', 'main'])
    assert.deepEqual([approvals(), standing()], [2, 1])
    await run(90, 30)
    assert.equal(read.length, 2, 'and by no other')
  })

  it('can be asked for by the owner before the quiet period ends', async () => {
    await movedAndBack()
    const process = await boot(w, options)
    const asked = await process.ask(config(30))
    assert.match(asked.out, /queued acme\/api#1/)
    await run(20, 30)
    assert.deepEqual(read, ['main', 'main'])
    assert.equal(standing(), 1)
    assert.ok(process.store.reviewsOn(DAY) >= 1)
  })

  it('cannot be asked for while GitHub still shows it, so two never stand', async () => {
    await approvedOnMain()
    const dismiss = w.writer.dismissReview.bind(w.writer)
    w.writer.dismissReview = () =>
      Promise.resolve({ ok: false, kind: 'server', message: 'try again' })
    retarget('release')
    await run(5)
    const process = await boot(w, options)
    const asked = await process.ask(config(0))
    assert.match(asked.out, /already reviewed at its current head/)
    await run(20)
    assert.deepEqual([read.length, standing()], [1, 1])

    w.writer.dismissReview = dismiss
    await run(40)
    assert.deepEqual(read, ['main', 'release'])
    assert.deepEqual([approvals(), standing()], [2, 1])
  })
})
