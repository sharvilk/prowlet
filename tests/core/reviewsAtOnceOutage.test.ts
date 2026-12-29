// An outage fails every review. With several places it pauses reviews as it does with one: before any job has used
// up its attempts, and after no more failed reviews than the breaker's threshold plus the places.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { describe, it } from 'node:test'

import { BREAKER_THRESHOLD, readBreaker } from '../../src/core/breaker.js'
import { MIN, T0, newFolder, world } from '../crashRig.js'
import { clean, failing, placesConfig, sideBySide } from '../reviewsSideBySideRig.js'

const KINDS = ['timeout', 'not-json', 'truncated', 'bad-envelope', 'killed-by-signal']

/** A small seeded generator. */
function random(seed: number): (n: number) => number {
  let x = seed * 2654435761
  return (n) => {
    x = (Math.imul(x >>> 0, 1664525) + 1013904223) >>> 0
    return Math.floor((x / 2 ** 32) * n)
  }
}

/** Runs the service with `jobs` queued, every review failing after `length` of its own time, until reviews pause. */
async function outage(
  places: number,
  jobs: number,
  length: (job: number) => number,
  kind: () => string,
) {
  const folder = newFolder()
  const w = world(folder)
  const s = sideBySide(w)
  const numbers = Array.from({ length: jobs }, (_, at) => at + 1)
  const ends = new Map<number, number>()
  let now = 0
  let failed = 0
  let atPause: { failed: number; states: string } | undefined
  const step = (): void => {
    const state = w.opened.at(-1)!.getState()
    if (readBreaker(state.breaker).until !== null) {
      atPause ??= { failed, states: s.states() }
      return
    }
    for (const one of s.running)
      if (!ends.has(one.number)) ends.set(one.number, now + length(one.number))
    const next = [...s.running].sort((a, b) => ends.get(a.number)! - ends.get(b.number)!)[0]
    if (next === undefined) return
    now = ends.get(next.number)!
    ends.delete(next.number)
    failed++
    next.end(failing(kind()))
  }
  try {
    let over = false
    const service = s
      .start(
        placesConfig(places),
        () => numbers.forEach((n) => s.queued(n)),
        Array.from({ length: 6 * jobs + 6 }, () => step),
        { every: 1000 },
      )
      .finally(() => (over = true))
    // with one place the loop waits for the review itself and never sleeps beside it
    while (places === 1 && !over) {
      await nextTurn()
      if (s.running.length > 0) step()
    }
    await service
  } finally {
    for (const store of w.opened) store.close()
    rmSync(folder, { recursive: true, force: true })
  }
  return atPause
}

function check(found: Awaited<ReturnType<typeof outage>>, places: number, where: string): void {
  assert.ok(found, `${where}: reviews never paused`)
  assert.doesNotMatch(found.states, / failed/, `${where}: a job was given up`)
  // the failure that trips is noticed at the next look, and reviews that ran beside it end after
  assert.ok(
    found.failed <= BREAKER_THRESHOLD + places,
    `${where}: ${found.failed} reviews failed before the pause`,
  )
}

/**
 * Runs the service over an outage of `hours` until every job has ended: a review that ends before the outage is over
 * fails, a later one works. Returns how many jobs were given up, and how many had already spent two attempts when
 * reviews first paused: what the first round, several failures side by side, costs beyond one place's.
 */
async function longOutage(
  places: number,
  jobs: number,
  hours: number,
  length: (job: number) => number,
  kind: () => string,
) {
  const folder = newFolder()
  const w = world(folder)
  const s = sideBySide(w)
  const numbers = Array.from({ length: jobs }, (_, at) => at + 1)
  const ends = new Map<number, number>()
  const back = T0 + hours * 60 * MIN
  let stop = (): void => undefined
  let settled = false
  let twice: number | undefined
  const step = (): void => {
    const store = w.opened.at(-1)!
    if (readBreaker(store.getState().breaker).until !== null)
      twice ??= store.listJobs().filter((job) => job.attempts >= 2).length
    if (store.listJobs(['queued', 'reviewing']).length === 0) {
      settled = true
      return stop()
    }
    for (const one of s.running)
      if (!ends.has(one.number)) ends.set(one.number, w.clock.now() + length(one.number) * MIN)
    const next = [...s.running].sort((a, b) => ends.get(a.number)! - ends.get(b.number)!)[0]
    if (next === undefined) {
      const until = readBreaker(store.getState().breaker).until
      if (until !== null && until > w.clock.now()) w.clock.set(until)
      return
    }
    const end = Math.max(w.clock.now(), ends.get(next.number)!)
    w.clock.set(end)
    ends.delete(next.number)
    next.end(end < back ? failing(kind()) : clean())
  }
  let states: string
  try {
    let over = false
    const service = s
      .start(
        placesConfig(places),
        () => numbers.forEach((n) => s.queued(n)),
        Array.from({ length: 2000 }, () => (booted) => {
          stop = () => booted.signal('SIGTERM')
          step()
        }),
        { every: 1000, stepsMoveClock: true },
      )
      .finally(() => (over = true))
    while (places === 1 && !over) {
      await nextTurn()
      if (s.running.length > 0) step()
    }
    await service
    states = s.states()
  } finally {
    for (const store of w.opened) store.close()
    rmSync(folder, { recursive: true, force: true })
  }
  assert.ok(settled, `jobs still open with ${places} places: ${states}`)
  const givenUp = states.split(', ').filter((one) => one.endsWith(' failed')).length
  return { givenUp, twice: twice ?? 0 }
}

/** One outage, with one place and with `places`: the same jobs, review lengths and failures. */
async function compared(
  places: number,
  jobs: number,
  hours: number,
  length: (job: number) => number,
  kinds: readonly string[],
) {
  const run = (n: number) => {
    let at = 0
    return longOutage(n, jobs, hours, length, () => kinds[at++ % kinds.length]!)
  }
  const one = await run(1)
  const several = await run(places)
  return { one: one.givenUp, several: several.givenUp, firstRound: several.twice }
}

describe('an outage with several reviews at once', () => {
  for (const [places, jobs] of [
    [1, 2],
    [2, 2],
    [2, 6],
    [4, 2],
    [4, 8],
  ] as const) {
    it(`pauses with ${places} places and ${jobs} jobs`, async () => {
      check(
        await outage(
          places,
          jobs,
          () => 1,
          () => 'timeout',
        ),
        places,
        `${places}/${jobs}`,
      )
    })
  }

  it('pauses when one review is far slower than the others', async () => {
    for (const places of [2, 3, 4]) {
      for (const jobs of [2, 5]) {
        const found = await outage(
          places,
          jobs,
          (n) => (n === 2 ? 1000 : 1),
          () => 'not-json',
        )
        check(found, places, `${places}/${jobs}`)
      }
    }
  })

  it('pauses whatever the failures and their lengths', async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const roll = random(seed)
      const places = 1 + roll(4)
      const jobs = 2 + roll(9)
      const found = await outage(
        places,
        jobs,
        () => 1 + roll(roll(2) === 0 ? 3 : 100),
        () => KINDS[roll(KINDS.length)]!,
      )
      check(found, places, `seed ${seed}, ${places} places, ${jobs} jobs`)
    }
  })

  const named = [
    [2, 2, 3, ['timeout']],
    [4, 4, 3, ['timeout']],
    [3, 6, 6, ['not-json']],
    [4, 10, 6, KINDS],
  ] as const
  for (const [places, jobs, hours, kinds] of named) {
    it(`gives up no more than one place does: ${places} places, ${jobs} jobs, ${hours} hours of ${kinds.join(' and ')}`, async () => {
      const found = await compared(places, jobs, hours, () => 5, kinds)
      assert.ok(
        found.several <= found.one,
        `${found.several} given up, ${found.one} with one place`,
      )
    })
  }

  it('gives up no more than one place does, plus what the first round cost, over outages of every shape', async () => {
    const worse: string[] = []
    for (let seed = 1; seed <= 40; seed++) {
      const roll = random(seed)
      const places = 2 + roll(3)
      const jobs = 2 + roll(9)
      const hours = 1 + roll(6)
      const lengths = Array.from({ length: jobs }, () => 1 + roll(10))
      const pick = roll(KINDS.length + 2)
      const kinds =
        pick < KINDS.length ? [KINDS[pick]!] : pick === KINDS.length ? KINDS : ['exit-code']
      const found = await compared(places, jobs, hours, (n) => lengths[n - 1]!, kinds)
      if (found.several > found.one + found.firstRound)
        worse.push(
          `seed ${seed}: ${places} places, ${jobs} jobs, ${hours} h: ${found.several} given up, ${found.one} with one, ${found.firstRound} after the first round`,
        )
    }
    assert.deepEqual(worse, [])
  })
})
