// A big review lets ordinary ones pass, through whole turns of `prowlet start`: the real loop, watcher, claim,
// scheduler and database, with a fake review that calls the hook between its "parts" as the big panel does.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { parseEnvelope } from '../../src/core/envelope.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import { APPROVE, DAY, MIN, POST, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { Boot, BootOptions, World } from '../crashRig.js'
import { json } from '../fake-github.js'
import { OWNER, pullJson, searchJson, sha } from '../fixtures/github.js'
import { SESSION_LIMIT, ranWith } from '../fixtures/usageLimit.js'
import { panelReview } from '../panelFixtures.js'

let folder: string
let w: World
beforeEach(() => {
  folder = newFolder()
  w = world(folder)
})
afterEach(() => {
  for (const store of w.opened) {
    try {
      store.close()
    } catch {
      // closed already
    }
  }
  rmSync(folder, { recursive: true, force: true })
})

type Given = Parameters<NonNullable<BootOptions['reviewer']>>[0]

const headOf = (n: number): string => sha(0xa0 + n)

/** Pull request `n` on GitHub; a big one is past the big-review bar by GitHub's own counts. */
function pull(n: number, big = false, head = headOf(n)): void {
  w.gh.on(`/repos/acme/api/issues/${n}/timeline`, json(200, []))
  w.gh.on(`/repos/acme/api/pulls/${n}`, (path) => {
    if (path.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
    if (path.includes('/reviews')) return json(200, [])
    return json(200, {
      ...(pullJson({ number: n, head, users: [OWNER] }) as object),
      additions: big ? 5000 : 3,
      deletions: 0,
      changed_files: 1,
      mergeable: true,
      mergeable_state: 'clean',
    })
  })
}

/** A pull request queued before the service starts. */
function queued(n: number, big = false): void {
  pull(n, big)
  const store = w.opened.at(-1)
  assert.ok(store)
  enqueue(store, n, headOf(n))
}

/** The big pull request #1, asked for, so that it is claimed ahead of the ordinary ones already queued. */
function bigFirst(): void {
  queued(1, true)
  assert.equal(w.opened.at(-1)!.requestReview('acme/api', 1, w.clock.now()), 'moved-up')
}

/** `POST` with no wait for a new pull request's head to stand still, so that an arrival is ready at once. */
const NOW = `${POST}first_review_wait_minutes = 0\n`

/** A review request that arrives at GitHub now: only a watcher pass can find it. */
const arrived: number[] = []
function arrives(...numbers: number[]): void {
  for (const n of numbers) pull(n)
  arrived.push(...numbers)
  w.gh.on('/search/issues', () =>
    json(200, searchJson(arrived.map((n) => ({ repo: 'acme/api', number: n })))),
  )
}
beforeEach(() => void (arrived.length = 0))

const clean = (): PanelReviewResult => {
  const result = panelReview({})
  assert.ok(result.ok)
  return {
    ...result,
    passUsage: [
      {
        pass: 'correctness',
        usage: {
          inputTokens: 10,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.25,
          turns: 1,
          durationMs: 1,
          apiDurationMs: 1,
          models: [],
        },
      },
    ],
  } as PanelReviewResult
}

const failing = (kind: string): PanelReviewResult =>
  ({ ok: false, stage: 'correctness', failure: { kind, detail: kind } }) as PanelReviewResult

const limited = (): PanelReviewResult => {
  const parsed = parseEnvelope(ranWith({ code: 1, stdout: `${SESSION_LIMIT}\n` }))
  assert.ok(!parsed.ok)
  return { ok: false, stage: 'correctness', failure: parsed.failure } as PanelReviewResult
}

type Script = {
  /** How many gaps the big review (#1) opens. */
  gaps?: number
  /** Run before gap `at`, as the part before it ends: what arrives while it was running. */
  during?: (at: number) => void
  /** What the review of an ordinary pull request does. */
  ordinary?: (given: Given) => PanelReviewResult | Promise<PanelReviewResult>
}

/** What ran, in order, and the most that ran at once (the big review counts only while it has not stood aside). */
function scripted(script: Script = {}) {
  const ran: string[] = []
  let passes = 0
  const most = { passes: 0 }
  /** True while a big review is running, its gaps included. */
  let underBig = false
  const pass = async <T>(name: string, work: () => T | Promise<T>): Promise<T> => {
    most.passes = Math.max(most.passes, ++passes)
    ran.push(name)
    try {
      return await work()
    } finally {
      passes--
    }
  }
  const reviewer = async (given: Given): Promise<PanelReviewResult> => {
    if (![1, 9, 99].includes(given.number)) {
      if (underBig) {
        assert.equal(given.standAside, undefined, 'a review beside a big one gives no way')
      }
      return pass(`#${given.number}`, () => (script.ordinary ?? clean)(given))
    }
    underBig = true
    // only #1 opens gaps; another big one runs straight through
    const gaps = given.number === 1 ? (script.gaps ?? 1) : 0
    for (let at = 0; at < gaps; at++) {
      await pass(`part ${at + 1}`, () => {
        // a part takes minutes, so a poll is due again when it ends
        w.clock.set(w.clock.now() + 5 * MIN)
        script.during?.(at)
      })
      await given.standAside?.()
      if (given.signal?.aborted === true) return failing('aborted')
    }
    await pass('last part', () => undefined)
    underBig = false
    return clean()
  }
  return { ran, most, reviewer }
}

const stateOf = (n: number): string[] =>
  (w.opened.at(-1)?.listJobs() ?? []).filter((j) => j.number === n).map((j) => j.state)

const details = (n: number): string[] =>
  (w.opened.at(-1)?.listPullEvents('acme/api', n, 100) ?? []).map((e) => e.detail).reverse()

async function started(script: Script, setup: () => void, config = NOW, turns = 3) {
  const run = scripted(script)
  const booted = await boot(w, { reviewer: run.reviewer })
  setup()
  const { out } = await booted.start(config, turns)
  return { ...run, ...booted, out }
}

describe('a big review lets ordinary ones pass', () => {
  it('reviews and posts one that arrives during a part before the next part starts', async () => {
    let commentedAtPart = -1
    const run = await started(
      {
        gaps: 2,
        during: (at) => {
          if (at === 0) arrives(2)
          else commentedAtPart = w.count('COMMENTED')
        },
      },
      () => queued(1, true),
    )
    assert.deepEqual(run.ran, ['part 1', '#2', 'part 2', 'last part'])
    assert.equal(run.most.passes, 1)
    assert.equal(commentedAtPart, 1, 'posted before the big one went on')
    assert.equal(w.count('COMMENTED'), 2)
    assert.deepEqual(stateOf(1), ['done'])
    assert.deepEqual(stateOf(2), ['done'])
    // each has its own cost, and the day counts both
    const usage = run.store.listUsage(null)
    assert.equal(usage.length, 2)
    assert.equal(new Set(usage.map((u) => u.number)).size, 2)
    assert.equal(run.store.reviewsOn(DAY), 2)
    assert.ok(details(2).includes('review started while a large review waits its turn'), run.out)
    assert.ok(
      details(1).includes('the large review goes on, after waiting for 1 other review'),
      details(1).join('\n'),
    )
  })

  it('runs at most three in one gap, the asked-for one first, and the rest in the next', async () => {
    const run = await started({ gaps: 2 }, () => {
      bigFirst()
      for (const n of [2, 3, 4, 5]) queued(n)
      assert.equal(w.opened.at(-1)!.requestReview('acme/api', 5, w.clock.now()), 'moved-up')
    })
    assert.deepEqual(run.ran, ['part 1', '#5', '#2', '#3', 'part 2', '#4', 'last part'])
  })

  it('never claims another big one, however long it has waited', async () => {
    const run = await started(
      {
        during: () => {
          w.clock.set(w.clock.now() + 24 * 60 * MIN)
        },
      },
      () => {
        queued(1, true)
        queued(9, true)
        w.opened.at(-1)!.requestReview('acme/api', 1, w.clock.now())
        w.opened.at(-1)!.requestReview('acme/api', 9, w.clock.now())
      },
      NOW,
      1,
    )
    assert.deepEqual(run.ran.slice(0, 2), ['part 1', 'last part'])
    assert.ok(!run.ran.slice(0, 2).includes('#9'))
  })

  it('leaves the pull request under review alone when its head moves meanwhile', async () => {
    let queuedMeanwhile: string[] = []
    const run = await started(
      {
        during: () => {
          arrives(2)
          arrived.push(1)
          pull(1, false, sha(0xbb))
        },
        ordinary: () => {
          queuedMeanwhile = stateOf(1)
          return clean()
        },
      },
      () => queued(1, true),
      NOW,
      1,
    )
    assert.deepEqual(run.ran, ['part 1', '#2', 'last part'])
    assert.deepEqual(queuedMeanwhile, ['reviewing'], 'nothing was queued for it during the gap')
  })

  it('never claims a queued job of a pull request that is under review', async () => {
    const run = await started(
      {
        // as `prowlet review` from another process would queue it: the new head of the one under review
        during: () => {
          pull(1, false, sha(0xbb))
          enqueue(w.opened.at(-1)!, 1, sha(0xbb))
          // another one behind it, so the claim has something it may take
          queued(2)
        },
      },
      () => queued(1, true),
      NOW,
      1,
    )
    assert.deepEqual(run.ran.slice(0, 3), ['part 1', '#2', 'last part'])
  })

  /** `POST` with one more line in its `[schedule]` table. */
  const scheduled = (line: string): string =>
    NOW.replace('wait_for_interactive = false\n', `wait_for_interactive = false\n${line}\n`)
  const holds: [string, () => void, string?][] = [
    ['the owner paused reviewing', () => w.opened.at(-1)!.patchState({ paused: true })],
    ['the daily cap is reached', () => undefined, scheduled('max_reviews_per_day = 1')],
    [
      'quiet hours began',
      // the clock starts at 13:00 in Los Angeles, so the part ends inside the window
      () => w.clock.set(w.clock.now() + 60 * MIN),
      scheduled('quiet_hours = "13:30-23:00"'),
    ],
    [
      'a rate-limit signal holds reviews',
      () =>
        w.opened.at(-1)!.patchState({ throttle: { streak: 1, until: w.clock.now() + 60 * MIN } }),
    ],
  ]
  for (const [name, hold, config] of holds) {
    it(`starts nothing in a gap when ${name}`, async () => {
      const run = await started(
        {
          during: () => {
            arrives(2)
            hold()
          },
        },
        () => queued(1, true),
        config ?? NOW,
        1,
      )
      assert.deepEqual(run.ran.slice(0, 2), ['part 1', 'last part'])
      assert.deepEqual(stateOf(1), ['done'])
    })
  }

  it('goes on when the ordinary one fails, and the failed one is tried once in the gap', async () => {
    const run = await started(
      { ordinary: () => failing('exit-code') },
      () => {
        bigFirst()
        queued(2)
      },
      NOW,
      1,
    )
    assert.deepEqual(run.ran.slice(0, 3), ['part 1', '#2', 'last part'])
    assert.deepEqual(stateOf(1), ['done'])
  })

  it('goes on after the ordinary one met the usage limit, and starts no other', async () => {
    const run = await started(
      { gaps: 2, ordinary: limited },
      () => {
        bigFirst()
        queued(2)
        queued(3)
      },
      NOW,
      1,
    )
    // the big one finished, which shows Claude answers: the pause goes, and the refused one is asked for once more
    assert.deepEqual(run.ran, ['part 1', '#2', 'part 2', 'last part', '#2'])
    assert.deepEqual(stateOf(1), ['done'])
    assert.deepEqual(stateOf(2), ['queued'])
    assert.deepEqual(stateOf(3), ['queued'])
    assert.equal(run.store.reviewsOn(DAY), 1, 'the refused one is not counted')
  })

  it('finishes and posts before an error thrown beside it reaches the service', async () => {
    const run = scripted({
      ordinary: () => {
        throw new Error('the disk is gone')
      },
    })
    const booted = await boot(w, { reviewer: run.reviewer })
    bigFirst()
    queued(2)
    const { code, out } = await booted.start(NOW, 3)
    assert.equal(code, 1)
    assert.match(out, /failed unexpectedly/)
    assert.deepEqual(run.ran, ['part 1', '#2', 'last part'])
    assert.deepEqual(stateOf(1), ['done'])
    assert.equal(w.count('COMMENTED'), 1)
  })

  it('reports both when a gap throws and the large review then throws too', async () => {
    const run = scripted({
      ordinary: () => {
        throw Object.assign(new Error('the disk is gone'), { code: 'EIO' })
      },
    })
    const booted = await boot(w, {
      reviewer: async (given) => {
        const result = await run.reviewer(given)
        if (given.number === 1) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
        return result
      },
    })
    bigFirst()
    queued(2)
    const { code, out } = await booted.start(NOW, 3)
    assert.equal(code, 1)
    assert.match(out, /failed unexpectedly \(EIO\)/)
    assert.match(out, /failed unexpectedly \(ENOSPC\)/)
  })

  it('ends both on a stop, and both go back to the queue once', async () => {
    const stop = { now: (): void => undefined }
    const run = scripted({
      ordinary: async (given) => {
        stop.now()
        assert.equal(given.signal?.aborted, true)
        return failing('aborted')
      },
    })
    const booted = await boot(w, { reviewer: run.reviewer })
    bigFirst()
    queued(2)
    stop.now = () => booted.signal('SIGTERM')
    await booted.start(NOW, 50)
    assert.deepEqual(run.ran, ['part 1', '#2'])
    assert.deepEqual(stateOf(1), ['queued'])
    assert.deepEqual(stateOf(2), ['queued'])
    assert.equal(booted.store.reviewsOn(DAY), 0)
    assert.equal(w.count('COMMENTED'), 0)
  })

  it('puts both back once each after a kill with two reviews under way', async () => {
    const killed = w.arm('review')
    w.state.armed = null
    const run = scripted({
      ordinary: () => {
        w.state.armed = 'review'
        w.hit('review')
        return w.hang()
      },
    })
    const first = await boot(w, { reviewer: run.reviewer })
    bigFirst()
    queued(2)
    void first.start(NOW, 50)
    await killed
    const second = await boot(w, { reviewer: scripted({ gaps: 0 }).reviewer })
    assert.deepEqual([stateOf(1), stateOf(2)], [['reviewing'], ['reviewing']])
    assert.equal(second.store.reviewsOn(DAY), 2)
    const after = scripted()
    const third = await boot(w, { reviewer: after.reviewer })
    await third.start(NOW, 3)
    assert.deepEqual(
      details(1).filter((d) => d.includes('interrupted')),
      [],
    )
    assert.deepEqual(stateOf(1), ['done'])
    assert.deepEqual(stateOf(2), ['done'])
    assert.equal(third.store.reviewsOn(DAY), 2)
    assert.equal(w.count('COMMENTED'), 2)
    assert.ok(
      third.store
        .listEvents(100)
        .some((e) => e.detail === '2 interrupted reviews put back in the queue'),
    )
  })

  const approving = (line: string): string => `${APPROVE}first_review_wait_minutes = 0\n${line}\n`
  const changes: [string, string | null, string[]][] = [
    [
      'the approval mode was made stricter',
      approving('approval_mode = "strict"'),
      ['part 1', 'last part', '#2'],
    ],
    [
      'the repository was taken off the allow-list',
      approving('approval_mode = "balanced"')
        .replace('allow = "all"', 'allow = "list"')
        .replace('[repos."acme/api"]', '[repos."acme/other"]'),
      ['part 1', 'last part'],
    ],
    ['config.toml no longer reads', 'not = [toml', ['part 1', 'last part', '#2']],
    ['the file is unchanged', null, ['part 1', '#2', 'last part']],
  ]
  for (const [name, after, expected] of changes) {
    it(`reviews in a gap only under the settings in force: ${name}`, async () => {
      const before = approving('approval_mode = "balanced"')
      const run = scripted({
        during: () => {
          if (after !== null) booted.configure(after)
          queued(2)
        },
      })
      const booted: Boot = await boot(w, { reviewer: run.reviewer })
      bigFirst()
      await booted.start(before, 3)
      assert.deepEqual(run.ran.slice(0, expected.length), expected)
      assert.equal(run.ran.length, expected.length, run.ran.join())
    })
  }

  /** Pull request 2 as `pull` serves it, with the reviews written on it, which taking an approval back reads. */
  function pullWithReviews(head: string): void {
    w.gh.on('/repos/acme/api/pulls/2', (path) => {
      if (path.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
      const one = /\/reviews\/(\d+)/.exec(path)
      if (one !== null) {
        return json(
          200,
          w.reviews.find((r) => r.id === Number(one[1])),
        )
      }
      if (path.includes('/reviews')) {
        const submitted = new Date(w.clock.now()).toISOString()
        return json(
          200,
          w.reviews.map((r) => ({ ...r, submitted_at: submitted })),
        )
      }
      return json(200, {
        ...(pullJson({ number: 2, head, users: [OWNER] }) as object),
        mergeable: true,
        mergeable_state: 'clean',
      })
    })
  }

  it('takes an approval given in one gap back in a later one, once the head has moved', async () => {
    let dismissedAtLastPart = -1
    const run = scripted({
      gaps: 3,
      during: (at) => {
        if (at === 0) {
          queued(2)
          pullWithReviews(headOf(2))
        }
        if (at === 1) {
          assert.equal(w.count('APPROVED'), 1, 'approved in the first gap')
          pullWithReviews(sha(0xcc))
        }
        if (at === 2) dismissedAtLastPart = w.count('DISMISSED')
      },
    })
    const booted = await boot(w, { reviewer: run.reviewer })
    booted.store.pinRepository('acme/api', '5001', w.clock.now())
    bigFirst()
    await booted.start(`${APPROVE}first_review_wait_minutes = 0\n`, 3)
    assert.equal(dismissedAtLastPart, 1, 'withdrawn while the large review was still under way')
  })

  it('takes an approval back within minutes when the request reserve began in a gap', async () => {
    let resetAt: number | null = null
    w.gh.on('/notifications?all=true&per_page=1', () =>
      json(200, [], {
        'x-poll-interval': '60',
        ...(resetAt === null
          ? {}
          : {
              'x-ratelimit-resource': 'core',
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '10',
              'x-ratelimit-reset': String(Math.floor(resetAt / 1000)),
            }),
      }),
    )
    let dismissedAtLastPart = -1
    const run = scripted({
      gaps: 4,
      during: (at) => {
        w.clock.set(w.clock.now() + MIN)
        if (at === 0) {
          queued(2)
          pullWithReviews(headOf(2))
        }
        if (at === 1) resetAt = w.clock.now() + 58 * MIN
        if (at === 2) pullWithReviews(sha(0xcc))
        if (at === 3) dismissedAtLastPart = w.count('DISMISSED')
      },
    })
    const booted = await boot(w, { reviewer: run.reviewer })
    booted.store.pinRepository('acme/api', '5001', w.clock.now())
    bigFirst()
    const config = `${APPROVE}first_review_wait_minutes = 0\n[limits]\nreserve_requests = 100\n`
    await booted.start(config, 3)
    assert.equal(w.count('APPROVED'), 1)
    assert.equal(dismissedAtLastPart, 1, 'withdrawn in the gap after the push, not at the reset')
  })

  for (const switchedOff of [false, true]) {
    it(`${switchedOff ? 'queues no' : 'queues a'} follow-up for a push once follow-ups are ${switchedOff ? 'switched off' : 'on'}`, async () => {
      const on = `${NOW}[rereview]\non_new_commits = true\nquiet_minutes = 0\n`
      const run = scripted({
        gaps: 3,
        during: (at) => {
          if (at === 0) {
            queued(2)
            pullWithReviews(headOf(2))
          }
          if (at !== 1) return
          pullWithReviews(sha(0xcc))
          if (switchedOff)
            booted.configure(on.replace('on_new_commits = true', 'on_new_commits = false'))
        },
      })
      const booted = await boot(w, { reviewer: run.reviewer })
      booted.store.pinRepository('acme/api', '5001', w.clock.now())
      bigFirst()
      await booted.start(on, 4)
      assert.equal(run.ran.filter((one) => one === '#2').length, switchedOff ? 1 : 2)
    })
  }

  it('gives no way in a dry run', async () => {
    const hooks: unknown[] = []
    const booted = await boot(w, {
      reviewer: (given) => {
        hooks.push(given.standAside)
        return clean()
      },
    })
    queued(1, true)
    await booted.start(POST, 2, ['start', '--dry'])
    assert.deepEqual(hooks, [undefined])
  })

  it('gives no way in `run --once`, which reviews one and no more', async () => {
    const hooks: unknown[] = []
    const booted = await boot(w, {
      reviewer: (given) => {
        hooks.push(given.standAside)
        return clean()
      },
    })
    queued(1, true)
    await booted.start(POST, 2, ['run', '--once'])
    assert.deepEqual(hooks, [undefined])
  })
})

/** A small seeded generator, so that a failing run can be repeated. */
function seeded(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state * 48_271) % 2_147_483_647
    return state % below
  }
}

describe('random arrivals during a big review', () => {
  for (let seed = 1; seed <= 25; seed++) {
    it(`every job once, one at a time, none waits for more than its turn (seed ${seed})`, async () => {
      const random = seeded(seed)
      const gaps = 1 + random(4)
      let next = 10
      let other = false
      const during: number[][] = []
      for (let at = 0; at < gaps; at++) {
        const numbers = Array.from(
          { length: random(3) === 0 ? random(6) : random(3) },
          () => next++,
        )
        if (!other && random(5) === 0) {
          other = true
          numbers.push(99)
        }
        during.push(numbers)
      }
      // what should happen: a queue, at most three of it after each part, another big one only after this one
      const expected: string[] = []
      const waiting: string[] = []
      for (const [at, numbers] of during.entries()) {
        expected.push(`part ${at + 1}`)
        waiting.push(...numbers.filter((n) => n !== 99).map((n) => `#${n}`))
        expected.push(...waiting.splice(0, 3))
      }
      expected.push('last part', ...waiting)
      // the other big one is a last part of its own, once nothing else is left
      if (other) expected.push('last part')

      const run = await started(
        {
          gaps,
          during: (at) => {
            const numbers = during[at] ?? []
            arrives(...numbers)
            if (numbers.includes(99)) pull(99, true)
          },
        },
        bigFirst,
        NOW,
        3,
      )
      assert.deepEqual(run.ran, expected)
      assert.equal(run.most.passes, 1)
      for (const job of run.store.listJobs()) assert.equal(job.state, 'done', `#${job.number}`)
      assert.equal(run.store.listJobs().length, 1 + during.flat().length)
    })
  }
})
