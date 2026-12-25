// Days at random: colleagues' requests, pull requests of the owner's own, pushes, restarts, pauses, the day's limit and
// the key going off and on, with what must hold after every step and once everything is quiet.

import assert from 'node:assert/strict'
import { rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { firstReviewWaits } from '../../src/core/firstReviewWait.js'
import {
  OWN_HELD_MOST_MS,
  colleagueDueSoon,
  givesWay,
  keptForColleagues,
  pullName,
} from '../../src/core/ownQueue.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { OWNER } from '../fixtures/github.js'
import { MIN, config, ownRig } from '../ownRig.js'
import type { Pull } from '../ownRig.js'

/** A small seeded generator, so that a day that fails can be run again. */
function random(seed: number): (n: number) => number {
  let s = seed
  return (n) => {
    s = (s * 48_271) % 2_147_483_647
    return s % n
  }
}

type Seen = {
  claims: number
  own: number
  followUps: number
  listed: number
  held: number
  soon: number
}

async function day(seed: number, folder: string, seen: Seen): Promise<void> {
  const file = join(folder, `${seed}.db`)
  let store: WatchStore = await openWatchStore(file)
  const r = ownRig(() => store)
  const roll = random(seed)
  const cap = [null, 6, 12][roll(3)] as number | null
  r.state.cap = cap
  const posted = roll(2) === 0
  const on = config(posted ? 'post' : 'private')
  const off = config('off')
  r.state.watch = on
  let number = 0
  let paused = false
  /** Head reviewed, by pull request and commit. */
  const reviewedHeads = new Set<string>()
  /** A claim that neither finished nor was given back yet, as a process that stopped leaves it. */
  let running: ReviewJob | undefined

  const today = (): string => new Date(r.clock.now()).toISOString().slice(0, 10)

  const claim = async (step: string): Promise<boolean> => {
    const started = store.reviewsOn(today())
    if (cap !== null && started >= cap) return false
    const { ids, until } = firstReviewWaits(store, r.state.watch, r.clock.now())
    const waits = new Set(ids)
    const soon = colleagueDueSoon(
      store.listJobs(['queued']),
      OWNER,
      until,
      store.getState().followUpReadyAt,
      r.clock.now(),
    )
    // read before the claim: handing a job out ends its time
    const held = store.getState().ownHeldSince
    const since = (j: { repo: string; number: number }): number =>
      r.clock.now() - (held[pullName(j)] ?? r.clock.now())
    const before = store.listJobs(['queued']).filter((j) => !waits.has(j.id))
    const job = await r.claim()
    const after = store.listJobs(['queued'])
    const own = before.find((j) => j.id === job?.jobId)
    if (own !== undefined && givesWay(own, OWNER)) {
      seen.own++
      const colleague = after.filter((j) => j.author !== OWNER && !waits.has(j.id))
      assert.deepEqual(colleague, [], `${step}: an own one went ahead of a colleague's`)
      assert.ok(!keptForColleagues(cap, started), `${step}: an own one took a kept review`)
      assert.ok(
        !soon || since(own) >= OWN_HELD_MOST_MS,
        `${step}: an own one went ahead of a colleague's that was nearly ready`,
      )
    }
    if (job === undefined) {
      const left = after.filter((j) => !waits.has(j.id))
      assert.ok(
        left.every((j) => givesWay(j, OWNER) && (keptForColleagues(cap, started) || soon)),
        `${step}: a job that may start was left`,
      )
      if (left.length > 0 && soon) seen.soon++
      else if (left.length > 0) seen.held++
      return false
    }
    store.addReviews(today(), 1)
    const at = `${job.number}@${job.headSha}`
    assert.ok(!reviewedHeads.has(at), `${step}: ${at} reviewed twice`)
    running = job
    return true
  }
  const finish = (): void => {
    if (running === undefined) return
    reviewedHeads.add(`${running.number}@${running.headSha}`)
    seen.claims++
    r.finish(running, posted && running.author === OWNER)
    running = undefined
  }

  const anyPull = (): Pull | undefined => [...r.pulls.values()][roll(r.pulls.size || 1)]

  await r.pass(0)
  for (let i = 0; i < 90; i++) {
    const step = `seed ${seed}, step ${i}`
    const what = roll(20)
    if (what < 3) r.open(++number, false)
    else if (what < 6) r.open(++number, true, { createdAt: r.clock.now() + 3 * MIN })
    else if (what < 10) {
      const pull = anyPull()
      if (pull !== undefined) r.push(pull)
    } else if (what === 10) {
      // a restart: a fresh connection, and a review that was running goes back to the queue
      store.close()
      store = await openWatchStore(file)
      if (running !== undefined) store.unclaim(running.jobId, r.clock.now())
      running = undefined
    } else if (what === 11) paused = !paused
    else if (what === 12) r.state.watch = r.state.watch === on ? off : on
    await r.pass(roll(8) === 0 ? 600 : 1 + roll(14))
    finish()
    if (!paused && (await claim(step)) && roll(4) !== 0) finish()
  }

  // Everything goes quiet with the key on: the queue empties and every reviewed pull request is brought up to date.
  r.state.watch = on
  finish()
  for (let i = 0; i < 400; i++) {
    await r.pass(i % 4 === 0 ? 24 * 60 : 20)
    let more = true
    while (more) {
      more = await claim(`seed ${seed}, quiet ${i}`)
      finish()
    }
    if (i > 12 && store.listJobs(['queued', 'reviewing']).length === 0) break
  }
  assert.deepEqual(store.listJobs(['queued', 'reviewing']), [], `seed ${seed}: the queue empties`)
  for (const pull of r.pulls.values()) {
    if (!pull.own) continue
    const mine = store.listJobs().filter((j) => j.number === pull.number)
    if (!mine.some((j) => j.state === 'done')) continue
    const newest = mine.filter((j) => j.headSha === pull.head)
    assert.equal(newest.length, 1, `seed ${seed}: #${pull.number} has one job for its newest head`)
    const state = newest[0]?.state
    assert.ok(
      state === 'done' || state === 'backlog',
      `seed ${seed}: #${pull.number} was not brought up to date (${state ?? 'no job'})`,
    )
    if (mine.filter((j) => j.state === 'done').length > 1) seen.followUps++
    if (state !== 'backlog') continue
    seen.listed++
    const since = store.getState().ownSince['acme/api'] ?? 0
    assert.ok(
      store.listOutcomes('acme/api', pull.number).every((o) => o.outcomeAt < since),
      `seed ${seed}: #${pull.number} waits for a click although it was reviewed with the key on`,
    )
  }
  store.close()
}

describe('days at random', () => {
  it('never put an own pull request ahead of a colleague’s, follow every reviewed one, and end empty', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'prowlet-own-day-'))
    const seen: Seen = { claims: 0, own: 0, followUps: 0, listed: 0, held: 0, soon: 0 }
    try {
      for (let seed = 1; seed <= 24; seed++) await day(seed, folder, seen)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
    // the days did reach what they are here to check
    for (const [what, count] of Object.entries(seen)) assert.ok(count > 5, `${what}: ${count}`)
  })
})
