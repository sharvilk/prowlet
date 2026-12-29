// Random runs of `prowlet start` with one to four places: the real loop, watcher, claim, scheduler and database, with
// a scripted clock, GitHub and reviews. Between two turns of the loop something happens: a request arrives, a head is
// pushed, a pull request merges, a review ends (well, on a usage limit, throttled or failing), config.toml changes, or
// reviews are paused. The rules are checked after every step.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { describe, it } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { parseEnvelope } from '../../src/core/envelope.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import { localDay } from '../../src/core/zonedTime.js'
import { APPROVE, MIN, POST, enqueue, newFolder, world } from '../crashRig.js'
import { sha } from '../fixtures/github.js'
import { SESSION_LIMIT, ranWith } from '../fixtures/usageLimit.js'
import { clean, failing, headOf, placesConfig, sideBySide } from '../reviewsSideBySideRig.js'
import type { Running } from '../reviewsSideBySideRig.js'

const SEEDS = 200
const STEPS = 30
const DAY_CAP = 6

function random(seed: number): (below: number) => number {
  let a = seed
  return (below) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * below
  }
}

const limit = (): PanelReviewResult => {
  const parsed = parseEnvelope(ranWith({ code: 1, stdout: `${SESSION_LIMIT}\n` }))
  assert.ok(!parsed.ok)
  return { ok: false, stage: 'correctness', failure: parsed.failure } as PanelReviewResult
}

const seen: Record<string, number> = {}
const note = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1)

async function run(seed: number): Promise<void> {
  const next = random(seed)
  const pick = (n: number): number => Math.floor(next(n))
  const folder = newFolder()
  const w = world(folder)
  const s = sideBySide(w)
  const base = seed % 4 === 0 ? APPROVE : POST
  const config = (places: number): string =>
    placesConfig(
      places,
      base.replace('[schedule]\n', `[schedule]\nmax_reviews_per_day = ${DAY_CAP}\n`),
    )
  let file = config(1 + (seed % 4))
  let inForce = file
  let numbers = 0
  let paused = false
  /** The reviews under way when the last usage limit was met: their success must not lift the wait. */
  let beforeLimit = new Set<Running>()
  const started = new WeakMap<Running, { jobs: number; head: string }>()

  // no write to GitHub is under way while a pass searches, and every review posted is of the head that was read
  let writing = 0
  const read = new Set<string>()
  for (const name of ['createCommentReview', 'createApprovalReview'] as const) {
    const write = w.writer[name].bind(w.writer)
    w.writer[name] = async (input) => {
      writing++
      try {
        assert.ok(read.has(input.commitId), `posted a head nobody read: ${input.commitId}`)
        if (name === 'createApprovalReview') note('approval')
        await nextTurn()
        return await write(input)
      } finally {
        writing--
      }
    }
  }
  const get = w.gh.get.bind(w.gh)
  w.gh.get = (path, options) => {
    if (path.startsWith('/search/')) assert.equal(writing, 0, 'a pass ran beside a write')
    return get(path, options)
  }

  const store = () => w.opened.at(-1)!
  const jobsOf = (n: number) =>
    store()
      .listJobs()
      .filter((j) => j.number === n)
  const places = (): number => Number(/reviews_at_once = (\d)/.exec(inForce)?.[1])

  const check = (): void => {
    const running = s.running
    for (const one of running) {
      const under = jobsOf(one.number).find((j) => j.state === 'reviewing')
      assert.ok(under, `#${one.number} is read with no job under review`)
      read.add(under.headSha)
      let at = started.get(one)
      if (at === undefined) {
        note('review')
        // nothing starts under a config.toml that changed while others run
        if (running.every((r) => r === one || started.get(r) === undefined)) inForce = file
        else assert.equal(inForce, file, 'started under changed settings')
        assert.ok(!paused, 'started while paused')
        // one of his own that nobody asked for by hand never takes the last place
        const job = jobsOf(one.number).find((j) => j.state === 'reviewing')
        if (s.own.has(one.number) && job?.asked === 0 && !job.promoted && places() > 1) {
          const others = running.filter((r) => r !== one && started.has(r) && s.own.has(r.number))
          assert.ok(others.length < places() - 1, 'his own took the last place')
          note('own beside others')
        }
        at = { jobs: jobsOf(one.number).length, head: under.headSha }
        started.set(one, at)
      }
      // no pass touches a pull request under review
      const jobs = jobsOf(one.number)
      assert.equal(jobs.length, at.jobs, `a pass changed #${one.number}`)
      assert.equal(jobs.filter((j) => j.state === 'reviewing').length, 1, `#${one.number}`)
    }
    assert.ok(running.length <= places(), `${running.length} reviews in ${places()} places`)
    assert.ok(running.filter((r) => s.big.has(r.number)).length <= 1, 'two large ones')
    const today = store().reviewsOn(localDay(w.clock.now(), 'America/Los_Angeles'))
    assert.ok(today <= DAY_CAP, `${today} reviews in a day of ${DAY_CAP}`)
    if (today === DAY_CAP) note('the cap reached')
    if (running.length > 1) note(`${running.length} at once`)
  }

  const act = (configure: (text: string) => void): void => {
    const dice = pick(100)
    const one = s.running[pick(s.running.length)]
    if (dice < 25) {
      const n = ++numbers
      const big = pick(6) === 0
      if (pick(5) === 0) {
        s.own.add(n)
        s.pull(n, big)
        enqueue(store(), n, headOf(n))
        if (pick(3) === 0) store().requestReview('acme/api', n, w.clock.now())
        note('own')
      } else {
        if (big) s.big.add(n)
        s.arrives(n)
        if (big) note('large')
      }
    } else if (dice < 33 && numbers > 0) {
      const n = 1 + pick(numbers)
      s.heads.set(n, sha(0x1000 + pick(0x7fff)))
      note(s.running.some((r) => r.number === n) ? 'push during a review' : 'push')
    } else if (dice < 37 && numbers > 0) {
      s.merged.add(1 + pick(numbers))
      note('merge')
    } else if (dice < 43) {
      const places = 1 + pick(4)
      file = config(places)
      configure(file)
      note('settings changed')
    } else if (dice < 46) {
      paused = !paused
      store().patchState({ paused, pausedAt: paused ? w.clock.now() : null })
      note('pause')
    } else if (one !== undefined && dice < 96) {
      end(one, dice)
    }
  }

  /** Ends a review: well below 80, else on a usage limit, throttled or failing. */
  const end = (one: Running, dice: number): void => {
    if (dice < 80) {
      const older = beforeLimit.has(one)
      one.end(clean())
      if (older) {
        note('older success after a limit')
        setImmediate(() => setImmediate(() => verify(limitStays)))
      }
    } else if (dice < 84) {
      beforeLimit = new Set(s.running.filter((r) => r !== one))
      one.end(limit())
      note('limit')
    } else if (dice < 89) {
      one.end(failing('throttle'))
      note('throttle')
    } else {
      one.end(failing('timeout'))
      note('failure')
    }
  }

  const limitStays = (): void => {
    assert.ok(
      store().getState().usageLimit !== null || w.state.clearChecks > 0,
      'an older review lifted the wait',
    )
  }

  /** A check run outside a step: what it finds is thrown once the run is over. */
  let broke: unknown
  const verify = (work: () => void): void => {
    try {
      work()
    } catch (error) {
      broke ??= error
    }
  }

  // With one place the loop waits inside the review, so it is ended from outside the loop's sleeps.
  let ticking = true
  let watched: { one: Running; ticks: number } | undefined
  const tick = (): void => {
    if (!ticking) return
    const one = s.running[0]
    if (one !== undefined && s.running.length === 1) {
      if (watched?.one !== one) watched = { one, ticks: 0 }
      else if (++watched.ticks === 3) verify(check)
      else if (watched.ticks > 40 && places() === 1) end(one, pick(96))
    }
    setImmediate(tick)
  }
  tick()

  try {
    // two sessions: the second starts on what the stop of the first left
    for (let session = 0; session < 2; session++) {
      paused = false
      const steps = Array.from(
        { length: STEPS / 2 },
        () => (booted: { configure(t: string): void }) => {
          store().patchState({ paused })
          check()
          act(booted.configure)
        },
      )
      inForce = file
      const result = await s.start(file, () => undefined, steps, {
        every: (1 + pick(8)) * MIN,
      })
      assert.equal(result.code, 143, result.out)
      assert.equal(s.running.length, 0, 'a review outlived the service')
      for (const job of store().listJobs()) {
        assert.notEqual(job.state, 'reviewing', `#${job.number} was left under review`)
      }
      note('stop')
    }
    if (broke !== undefined) throw broke
  } finally {
    ticking = false
    for (const opened of w.opened) {
      try {
        opened.close()
      } catch {
        // closed already
      }
    }
    rmSync(folder, { recursive: true, force: true })
  }
}

describe('random runs with one to four places', () => {
  it(`keep every rule over ${SEEDS} seeds`, async () => {
    for (let seed = 0; seed < SEEDS; seed++) {
      try {
        await run(seed)
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error })
      }
    }
    for (const what of [
      'review',
      '2 at once',
      '3 at once',
      '4 at once',
      'own',
      'large',
      'push during a review',
      'merge',
      'settings changed',
      'limit',
      'older success after a limit',
      'throttle',
      'failure',
      'approval',
      'stop',
      'the cap reached',
    ]) {
      assert.ok((seen[what] ?? 0) > 0, `the runs never met: ${what}`)
    }
  })
})
