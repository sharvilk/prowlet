// Several reviews at once through whole turns of `prowlet start`.

import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { rmSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { parseEnvelope } from '../../src/core/envelope.js'
import { NOTHING_RECLAIMED } from '../../src/core/passRecovery.js'
import { runLoop } from '../../src/core/loop.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import { APPROVE, MIN, T0, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
import { fixedClock, scriptedRng } from '../fakes.js'
import { sha } from '../fixtures/github.js'
import { SESSION_LIMIT, ranWith } from '../fixtures/usageLimit.js'
import { failing, headOf, placesConfig, sideBySide } from '../reviewsSideBySideRig.js'

let folder: string
let w: World
let s: ReturnType<typeof sideBySide>
beforeEach(() => {
  folder = newFolder()
  w = world(folder)
  s = sideBySide(w)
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

const limited = (): PanelReviewResult => {
  const parsed = parseEnvelope(ranWith({ code: 1, stdout: `${SESSION_LIMIT}\n` }))
  assert.ok(!parsed.ok)
  return { ok: false, stage: 'correctness', failure: parsed.failure } as PanelReviewResult
}

const queue =
  (...numbers: number[]) =>
  (): void => {
    for (const n of numbers) s.queued(n)
  }
const nothing = (): void => undefined

describe('reviews side by side', () => {
  it('runs as many as there are places, and posts each as it ends', async () => {
    await s.start(placesConfig(3), queue(1, 2, 3, 4), [
      () => {
        assert.deepEqual(s.numbers(), [1, 2, 3])
        s.at(2).end()
      },
      () => {
        assert.equal(w.count('COMMENTED'), 1)
        assert.deepEqual(s.numbers(), [1, 3, 4])
        for (const one of [...s.running]) one.end()
      },
      nothing,
    ])
    assert.equal(w.count('COMMENTED'), 4)
    assert.equal(s.most(), 3)
    assert.equal(s.states(), '#1 done, #2 done, #3 done, #4 done')
  })

  it('sweeps old rows while a review is under way, however long the queue lasts', async () => {
    const sweeps: number[] = []
    w.gh.date = () => w.clock.now()
    const setup = (): void => {
      queue(1, 2)()
      const store = w.opened.at(-1)!
      const sweep = store.sweepRetention.bind(store)
      store.sweepRetention = (at, days) => {
        sweeps.push(s.running.length)
        return sweep(at, days)
      }
    }
    await s.start(placesConfig(2), setup, [nothing, nothing, nothing], { every: 61 * MIN })
    assert.ok(sweeps.filter((running) => running === 2).length >= 2, sweeps.join())
  })

  it('sweeps by the retention settings of a changed config.toml that waits for the reviews to end', async () => {
    const used: string[] = []
    w.gh.date = () => w.clock.now()
    const setup = (): void => {
      queue(1, 2)()
      const store = w.opened.at(-1)!
      const set = store.setRetention.bind(store)
      const sweep = store.sweepRetention.bind(store)
      let rows: number | null = null
      store.setRetention = (limits) => {
        rows = limits.historyRowsKept
        set(limits)
      }
      store.sweepRetention = (at, days) => {
        used.push(`${days}/${rows}`)
        return sweep(at, days)
      }
    }
    const changed = `${placesConfig(2)}[rereview]\nkeep_review_days = 30\n[limits]\nhistory_rows_kept = 0\n`
    await s.start(
      placesConfig(2),
      setup,
      [(booted) => booted.configure(changed), nothing, nothing],
      {
        every: 61 * MIN,
      },
    )
    assert.equal(used.at(-1), '30/null', used.join())
  })

  // #1 is posted and then pushed while #2 is still under review; `change` is config.toml from the push on
  for (const [name, change, followsUp] of [
    ['queues a follow-up', (config: string) => config, true],
    [
      'queues no follow-up once config.toml names another account',
      (config: string) => config.replace(/account = "[^"]*"/, 'account = "somebody-else"'),
      false,
    ],
    [
      'follows up as config.toml says now, before it can be applied',
      (config: string) => `${config}[rereview]\non_new_commits = false\n`,
      false,
    ],
  ] as const) {
    it(`${name} while a review is under way`, async () => {
      const config = placesConfig(2)
      let states = ''
      const wait = nothing
      await s.start(
        config,
        queue(1, 2),
        [
          () => s.at(1).end(),
          (booted) => {
            s.heads.set(1, sha(0xee))
            booted.configure(change(config))
          },
          wait,
          wait,
          wait,
          wait,
          () => {
            assert.ok(s.running.some((one) => one.number === 2))
            states = s.states()
          },
        ],
        { every: 6 * MIN },
      )
      assert.equal(/#1 (queued|reviewing)/.test(states), followsUp, states)
    })
  }

  it('counts a review a killed service may still be running as the big one', async () => {
    let held = 0
    const setup = (): void => {
      s.queued(1, true)
      s.queued(2, true)
      s.queued(3)
      // as a killed service left it: claimed, and its `claude` run still going
      held = w.opened.at(-1)!.claimNext(T0)!.id
    }
    await s.start(
      placesConfig(3),
      setup,
      [
        () => {
          assert.deepEqual(s.numbers(), [3])
          assert.equal(w.opened.at(-1)!.getState().bigWait?.left, true)
        },
        () => s.at(3).end(),
      ],
      { reclaim: () => ({ ...NOTHING_RECLAIMED, heldJobs: [held] }) },
    )
    assert.equal(s.states(), '#1 reviewing, #2 queued, #3 done')
  })

  it('tries a failed job again beside one a killed service left, which never ends', async () => {
    let held = 0
    const setup = (): void => {
      s.queued(1)
      s.queued(2)
      held = w.opened.at(-1)!.claimNext(T0)!.id
    }
    await s.start(
      placesConfig(3),
      setup,
      [() => s.at(2).end(failing('timeout')), () => {}, () => assert.deepEqual(s.numbers(), [2])],
      { reclaim: () => ({ ...NOTHING_RECLAIMED, heldJobs: [held] }) },
    )
  })

  it('records what a failed job waits for, and forgets it at the next start', async () => {
    await s.start(placesConfig(2), queue(1, 2), [
      () => s.at(2).end(failing('timeout')),
      () => {
        const store = w.opened.at(-1)!
        const id = (n: number): number => store.listJobs().find((j) => j.number === n)!.id
        assert.deepEqual(store.getState().restWait, [{ id: id(2), beside: [id(1)] }])
      },
    ])
    await s.start(placesConfig(2), () => {}, [
      () => assert.deepEqual(w.opened.at(-1)!.getState().restWait, []),
    ])
  })

  it('runs one at a time with one place', async () => {
    const service = s.start(placesConfig(1), queue(1, 2), [], { stopAt: 1 })
    for (const n of [1, 2]) {
      while (s.running.length === 0) await nextTurn()
      assert.deepEqual(s.numbers(), [n])
      s.at(n).end()
    }
    await service
    assert.equal(s.most(), 1)
  })

  it('finds and starts one that arrives while another is read, and leaves a pushed one alone', async () => {
    await s.start(
      placesConfig(2),
      queue(1),
      [
        () => {
          s.heads.set(1, headOf(9))
          s.arrives(1, 2)
          s.heads.set(1, headOf(9))
        },
        () => {
          assert.deepEqual(s.numbers(), [1, 2])
          assert.equal(s.states(), '#1 reviewing, #2 reviewing')
          s.at(2).end()
        },
        () => s.at(1).end(),
        nothing,
        nothing,
      ],
      { every: 5 * MIN },
    )
    assert.equal(s.states(), '#1 done, #1 queued, #2 done')
  })

  it('starts nothing new after a usage limit, lets the others end, and keeps the pause', async () => {
    const run = await s.start(placesConfig(2), queue(1, 2, 3), [
      () => s.at(1).end(limited()),
      () => {
        assert.deepEqual(s.numbers(), [2])
        s.at(2).end()
      },
      () => assert.deepEqual(s.numbers(), []),
    ])
    assert.deepEqual(s.started, [1, 2])
    assert.ok(run.store.getState().usageLimit, 'the older review that worked left the pause')
    assert.equal(s.states(), '#1 queued, #2 done, #3 queued')
  })

  it('reviews one big one at a time and passes the other big one over', async () => {
    await s.start(
      placesConfig(3),
      () => {
        s.queued(1, true)
        s.queued(2, true)
        s.queued(3)
        const store = w.opened.at(-1)!
        store.requestReview('acme/api', 1, w.clock.now())
        store.requestReview('acme/api', 2, w.clock.now())
      },
      [
        () => {
          assert.deepEqual(s.numbers(), [1, 3])
          assert.equal(s.at(1).given.standAside, undefined, 'a big one keeps its place')
        },
        () => {
          assert.deepEqual(s.numbers(), [1, 3])
          // kept for "Next in line": which one waits, and behind which
          const store = w.opened.at(-1)!
          const id = (n: number): number => store.listPullJobs('acme/api', n, 1)[0]!.id
          assert.deepEqual(store.getState().bigWait, { behind: id(1), ids: [id(2)] })
          s.at(1).end()
        },
        () => assert.deepEqual(s.numbers(), [2, 3]),
      ],
    )
    assert.equal(s.states(), '#1 done, #2 queued, #3 queued')
  })

  it('leads a review’s console lines with its pull request, not with an older pass’s summary', async () => {
    const two = await s.start(placesConfig(2), queue(1, 2), [
      () => s.at(1).end(),
      () => s.at(2).end(),
      nothing,
    ])
    const lines = two.out.split('\n').filter((line) => line.includes('review: acme/api#'))
    assert.ok(lines.length >= 2, two.out)
    for (const line of lines) assert.match(line, /^review: acme\/api#[12] /)
  })

  it('applies a changed config.toml only once nothing is under review, and starts nothing until then', async () => {
    await s.start(
      placesConfig(2),
      queue(1, 2, 3),
      [
        (booted) => {
          booted.configure(placesConfig(3))
          s.arrives(4)
        },
        () => {
          assert.deepEqual(s.numbers(), [1, 2])
          s.at(1).end()
        },
        () => {
          assert.deepEqual(s.numbers(), [2], 'nothing new while one still runs')
          s.at(2).end()
        },
        () => assert.deepEqual(s.numbers(), [3, 4]),
      ],
      { every: 5 * MIN },
    )
  })

  it('takes a change that was waiting even if config.toml stops reading meanwhile', async () => {
    await s.start(
      placesConfig(2),
      queue(1, 2, 3, 4, 5),
      [
        (booted) => booted.configure(placesConfig(3)),
        (booted) => booted.configure('[github'),
        () => {
          for (const one of [...s.running]) one.end()
        },
        nothing,
        () => assert.deepEqual(s.numbers(), [3, 4, 5]),
      ],
      { every: 5 * MIN },
    )
  })

  it('puts every review back on a stop', async () => {
    const run = await s.start(placesConfig(4), queue(1, 2, 3, 4), [
      () => assert.equal(s.running.length, 4),
    ])
    assert.equal(run.code, 143)
    assert.deepEqual(run.atEnd, {
      states: '#1 queued, #2 queued, #3 queued, #4 queued',
      running: 0,
    })
  })

  it('stops the others, awaits them and throws when one review throws', async () => {
    const run = await s.start(
      placesConfig(3),
      queue(1, 2, 3),
      [() => s.at(2).break(new TypeError('broken'))],
      { stopAt: 20 },
    )
    assert.notEqual(run.code, 0)
    assert.equal(run.sleeps.length, 1, 'ended by the error, not by the stop')
    assert.deepEqual(run.atEnd, { states: '#1 queued, #2 reviewing, #3 queued', running: 0 })
  })

  it('throws every error when several reviews throw, once all have ended', async () => {
    const run = await s.start(
      placesConfig(3),
      queue(1, 2, 3),
      [
        () => {
          const two = s.at(2)
          s.at(1).break(new TypeError('one'))
          two.break(new RangeError('two'))
        },
      ],
      { stopAt: 20 },
    )
    assert.notEqual(run.code, 0)
    assert.equal(s.running.length, 0)
    assert.equal(s.states(), '#1 reviewing, #2 reviewing, #3 queued')
  })

  it('puts three reviews a crash left back in the queue at the next start, and reads them one at a time', async () => {
    const run = await s.start(
      placesConfig(3),
      () => {
        queue(1, 2, 3)()
        const store = w.opened.at(-1)!
        for (let n = 0; n < 3; n++) assert.ok(store.claimNext(w.clock.now()))
        assert.equal(s.states(), '#1 reviewing, #2 reviewing, #3 reviewing')
      },
      [
        () => {
          assert.deepEqual(s.numbers(), [1])
          s.at(1).end()
        },
        () => assert.deepEqual(s.numbers(), [2], 'nothing says which of them ended the process'),
      ],
    )
    assert.equal(run.code, 143)
    assert.equal(s.states(), '#1 done, #2 queued, #3 queued')
  })

  it('posts the review that was being published when a stop arrived, and puts the other three back', async () => {
    let booted: { signal(name: 'SIGTERM'): void } | undefined
    const write = w.writer.createCommentReview.bind(w.writer)
    // set before the service is built: it keeps its own copy of the writer
    w.writer.createCommentReview = (input) => {
      booted?.signal('SIGTERM')
      return write(input)
    }
    const run = await s.start(
      placesConfig(4),
      queue(1, 2, 3, 4),
      [
        (service) => {
          booted = service
          s.at(3).end()
        },
      ],
      { stopAt: 20 },
    )
    assert.equal(run.code, 143)
    assert.equal(run.sleeps.length, 1)
    assert.equal(w.count('COMMENTED'), 1)
    assert.equal(run.atEnd.states, '#1 queued, #2 queued, #3 done, #4 queued')
  })

  it('passes and claims nothing while a finished review is being posted', async () => {
    let post = (): void => undefined
    const gate = new Promise<void>((resolve) => void (post = resolve))
    const write = w.writer.createCommentReview.bind(w.writer)
    let posting = false
    w.writer.createCommentReview = async (input) => {
      posting = true
      await gate
      return write(input)
    }
    const service = s.start(placesConfig(2), queue(1, 2, 3), [() => s.at(1).end()], {
      stopAt: 4,
      every: 5 * MIN,
    })
    while (!posting) await nextTurn()
    const asked = w.gh.paths().length
    const at = w.clock.now()
    for (let n = 0; n < 50; n++) await nextTurn()
    assert.equal(w.gh.paths().length, asked, 'GitHub was read beside the post')
    assert.equal(w.clock.now(), at)
    assert.deepEqual(s.started, [1, 2])
    post()
    await service
    assert.deepEqual(s.started.slice(0, 3), [1, 2, 3])
  })

  it('claims nothing after a pull request moved until the next poll', async () => {
    await s.start(
      placesConfig(2),
      queue(1, 2, 3),
      [
        () => s.at(1).end(failing('pull-request-moved')),
        () => assert.deepEqual(s.numbers(), [2], 'claimed before the poll'),
        nothing,
        () => assert.equal(s.running.length, 2),
      ],
      { every: 20_000 },
    )
  })

  it('runs the head-move pass past a pull request that is under review again', async () => {
    let atStart = 0
    let during = -1
    const reads = (): number => w.gh.paths('/repos/acme/api/pulls/1').length
    const wait = Array.from({ length: 6 }, () => nothing)
    await s.start(placesConfig(2, APPROVE), queue(1), [
      () => s.at(1).end(),
      () => {
        assert.equal(w.count('APPROVED'), 1)
        // a push, its job queued and claimed before the next head-move pass is due
        s.heads.set(1, headOf(9))
        enqueue(w.opened.at(-1)!, 1, headOf(9))
      },
      () => {
        assert.deepEqual(s.numbers(), [1])
        atStart = reads()
      },
      ...wait,
      () => {
        during = reads() - atStart
        s.at(1).end()
      },
    ])
    assert.equal(during, 0)
  })

  it('wakes the loop the moment a review finishes', async () => {
    const stop = new AbortController()
    const sleeps: AbortSignal[] = []
    let finish = (): void => undefined
    let actions = 0
    await runLoop({
      clock: fixedClock(1_000_000),
      rng: scriptedRng(0.5),
      stop: stop.signal,
      places: () => 2,
      sleep: async (_ms, signal) => {
        sleeps.push(signal)
        if (sleeps.length > 1) return stop.abort()
        assert.equal(signal.aborted, false)
        finish()
        for (let n = 0; n < 5; n++) await nextTurn()
        assert.equal(signal.aborted, true, 'the sleep did not end with the review')
      },
      watch: () => Promise.resolve({ pollSeconds: 60 }),
      next: () => Promise.resolve(actions++ === 0 ? { action: 'run' } : { action: 'idle' }),
      review: async (_standAside, place) => {
        assert.ok(place)
        await place.away(() => new Promise<void>((resolve) => void (finish = resolve)))
        return { ran: true }
      },
    })
    assert.equal(sleeps.length, 2)
    assert.equal(getEventListeners(stop.signal, 'abort').length, 0)
  })

  it('keeps no listener or entry of a finished review', async () => {
    let signal: AbortSignal | undefined
    const counts: number[] = []
    const step = (): void => {
      signal ??= s.running[0]?.given.signal
      if (signal) counts.push(getEventListeners(signal, 'abort').length - s.running.length)
      for (const one of [...s.running]) one.end(failing('aborted'))
    }
    await s.start(
      placesConfig(4),
      queue(1, 2, 3, 4),
      Array.from({ length: 260 }, () => step),
      {
        every: 1000,
      },
    )
    assert.ok(s.started.length >= 1000, `${s.started.length}`)
    assert.ok(Math.max(...counts) <= 2, `${Math.max(...counts)} listeners left over`)
  })
})
