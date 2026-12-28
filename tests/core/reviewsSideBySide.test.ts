// Several reviews at once through whole turns of `prowlet start`.

import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { rmSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { parseEnvelope } from '../../src/core/envelope.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import { MIN, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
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
          s.at(1).end()
        },
        () => assert.deepEqual(s.numbers(), [2, 3]),
      ],
    )
    assert.equal(s.states(), '#1 done, #2 queued, #3 queued')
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

  it('puts every review back on a stop', async () => {
    const run = await s.start(placesConfig(4), queue(1, 2, 3, 4), [
      () => assert.equal(s.running.length, 4),
    ])
    assert.equal(run.code, 143)
    assert.equal(s.states(), '#1 queued, #2 queued, #3 queued, #4 queued')
    assert.equal(s.running.length, 0)
  })

  it('stops the others, awaits them and throws when one review throws', async () => {
    const run = await s.start(
      placesConfig(3),
      queue(1, 2, 3),
      [() => s.at(2).break(new TypeError('broken'))],
      { stopAt: 20 },
    )
    assert.notEqual(run.code, 0)
    assert.equal(s.running.length, 0)
    assert.equal(s.states(), '#1 queued, #2 reviewing, #3 queued')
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

  it('puts three reviews a crash left back in the queue at the next start', async () => {
    const run = await s.start(
      placesConfig(3),
      () => {
        queue(1, 2, 3)()
        const store = w.opened.at(-1)!
        for (let n = 0; n < 3; n++) assert.ok(store.claimNext(w.clock.now()))
        assert.equal(s.states(), '#1 reviewing, #2 reviewing, #3 reviewing')
      },
      [() => assert.deepEqual(s.numbers(), [1, 2, 3])],
    )
    assert.equal(run.code, 143)
    assert.equal(s.states(), '#1 queued, #2 queued, #3 queued')
  })

  it('posts the review that was being published when a stop arrived, and puts the other three back', async () => {
    const service = s.start(
      placesConfig(4),
      queue(1, 2, 3, 4),
      [
        (booted) => {
          const write = w.writer.createCommentReview.bind(w.writer)
          w.writer.createCommentReview = (input) => {
            booted.signal('SIGTERM')
            return write(input)
          }
          s.at(3).end()
        },
      ],
      { stopAt: 20 },
    )
    const run = await service
    assert.equal(run.code, 143)
    assert.equal(w.count('COMMENTED'), 1)
    assert.equal(s.states(), '#1 queued, #2 queued, #3 done, #4 queued')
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
