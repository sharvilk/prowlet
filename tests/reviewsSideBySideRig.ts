// `prowlet start` with several places, over the real loop, watcher, claim, scheduler and database. Reviews are
// fakes that end when the test says; what happens between two turns of the loop is scripted in its sleeps.

import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'

import type { PanelReviewResult } from '../src/core/panel.js'
import { MIN, POST, boot, enqueue } from './crashRig.js'
import type { BootOptions, World } from './crashRig.js'
import { json } from './fake-github.js'
import { OWNER, pullJson, searchJson, sha } from './fixtures/github.js'
import { panelReview } from './panelFixtures.js'

export const headOf = (n: number): string => sha(0xa0 + n)

/** `POST` with `places` reviews at once and no wait for a new head to stand still. */
export const placesConfig = (places: number, config = POST): string =>
  `${config.replace('[schedule]\n', `[schedule]\nreviews_at_once = ${places}\n`)}first_review_wait_minutes = 0\n`

export const clean = (): PanelReviewResult => panelReview({})
export const failing = (kind: string): PanelReviewResult =>
  ({ ok: false, stage: 'correctness', failure: { kind, detail: kind } }) as PanelReviewResult

export type Running = {
  number: number
  given: Parameters<NonNullable<BootOptions['reviewer']>>[0]
  end(result?: PanelReviewResult): void
  break(error: unknown): void
}

export function sideBySide(w: World) {
  const running: Running[] = []
  const started: number[] = []
  let most = 0
  const big = new Set<number>()
  const heads = new Map<number, string>()
  const own = new Set<number>()
  const merged = new Set<number>()
  const arrived: number[] = []

  /** Pull request `n` on GitHub; a big one is past the big-review bar by GitHub's own counts. */
  function pull(n: number, isBig = false, head = headOf(n)): void {
    if (isBig) big.add(n)
    heads.set(n, head)
    w.gh.on(`/repos/acme/api/issues/${n}/timeline`, json(200, []))
    w.gh.on(`/repos/acme/api/pulls/${n}`, (path) => {
      if (path.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
      if (path.includes('/reviews')) return json(200, [])
      return json(200, {
        ...(pullJson({
          number: n,
          head: heads.get(n) ?? head,
          ...(own.has(n) ? { author: OWNER, users: [] } : { users: [OWNER] }),
        }) as object),
        ...(merged.has(n)
          ? { state: 'closed', merged: true, merged_at: '2026-11-25T20:00:00Z' }
          : {}),
        additions: big.has(n) ? 5000 : 3,
        deletions: 0,
        changed_files: 1,
        mergeable: true,
        mergeable_state: 'clean',
      })
    })
  }

  /** A pull request queued before the service starts. */
  function queued(n: number, isBig = false): void {
    pull(n, isBig)
    enqueue(w.opened.at(-1)!, n, headOf(n))
  }

  /** A review request that arrives at GitHub now: only a watcher pass can find it. */
  function arrives(...numbers: number[]): void {
    for (const n of numbers) pull(n)
    arrived.push(...numbers)
    w.gh.on(
      '/search/issues',
      json(200, searchJson(arrived.map((n) => ({ repo: 'acme/api', number: n })))),
    )
  }

  const reviewer: NonNullable<BootOptions['reviewer']> = (given) =>
    new Promise<PanelReviewResult>((resolve, reject) => {
      const done = (): void => {
        const at = running.indexOf(one)
        assert.ok(at >= 0, `#${given.number} is not running`)
        running.splice(at, 1)
        given.signal?.removeEventListener('abort', aborted)
      }
      const one: Running = {
        number: given.number,
        given,
        end: (result = clean()) => {
          done()
          resolve(result)
        },
        break: (error) => {
          done()
          reject(error as Error)
        },
      }
      const aborted = (): void => void setImmediate(() => one.end(failing('aborted')))
      assert.ok(!running.some((r) => r.number === given.number), `#${given.number} twice`)
      running.push(one)
      started.push(given.number)
      most = Math.max(most, running.length)
      given.signal?.addEventListener('abort', aborted, { once: true })
    })

  const at = (n: number): Running => {
    const found = running.find((r) => r.number === n)
    assert.ok(found, `#${n} is not running; running: ${running.map((r) => r.number).join()}`)
    return found
  }
  const numbers = (): number[] => running.map((r) => r.number).sort((a, b) => a - b)
  const states = (): string =>
    w.opened
      .at(-1)!
      .listJobs()
      .map((j) => `#${j.number} ${j.state}`)
      .sort()
      .join(', ')

  /**
   * `prowlet start` with `steps[i]` run inside the loop's i-th sleep; the service is stopped in the sleep after the
   * last step unless `stopAt` says otherwise. A step that fails is rethrown once the service has ended.
   */
  async function start(
    config: string,
    setup: () => void,
    steps: ((booted: Awaited<ReturnType<typeof boot>>) => void | Promise<void>)[],
    over: {
      stopAt?: number
      every?: number
      /** A step may move the clock itself; without this the sleep it runs in sets the clock back over it. */
      stepsMoveClock?: true
      reclaim?: BootOptions['reclaim']
    } = {},
  ) {
    let broke: unknown
    const booted = await boot(w, {
      reviewer,
      ...(over.reclaim === undefined ? {} : { reclaim: over.reclaim }),
      advance: (n) => {
        const before = w.clock.now()
        try {
          const step = steps[n - 1]
          if (step !== undefined) void step(booted)
        } catch (error) {
          broke ??= error
        }
        const moved = over.stepsMoveClock === true ? w.clock.now() - before : 0
        return moved + (over.every ?? MIN)
      },
    })
    setup()
    const result = await booted.start(config, over.stopAt ?? steps.length + 1)
    // as they are when the service has returned, before anything still pending runs
    const atEnd = { states: states(), running: running.length }
    for (let i = 0; i < 5; i++) await nextTurn()
    if (broke !== undefined) throw broke
    return { ...result, ...booted, atEnd }
  }

  return {
    running,
    started,
    most: () => most,
    heads,
    own,
    merged,
    big,
    pull,
    queued,
    arrives,
    at,
    numbers,
    states,
    start,
  }
}
