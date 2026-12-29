// What the views say about the queue with one place and with several: why a queued review waits, and whether the
// owner's own says it comes after a colleague's.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { waitingFacts } from '../../src/core/queueWaits.js'
import type { LineState } from '../../src/core/queueWaits.js'
import { spokenName } from '../../src/core/menubar-model.js'
import { describeNextAction } from '../../src/core/scheduler.js'
import type { NextAction } from '../../src/core/scheduler.js'
import { reviewNowWords } from '../../src/core/tui-render.js'
import { reviewNow } from '../../src/core/views.js'
import type { QueuedJob } from '../../src/core/watch-types.js'

const ME = 'octo-owner'
const job = (id: number, over: Partial<QueuedJob> = {}): QueuedJob =>
  ({
    id,
    repo: 'acme/api',
    number: id,
    author: 'sam',
    state: 'queued',
    promoted: false,
    asked: 0,
    ...over,
  }) as QueuedJob
const reading = (id: number, over: Partial<QueuedJob> = {}): QueuedJob =>
  job(id, { state: 'reviewing', ...over })
const mine = { author: ME }
const line = (places?: number, over: Partial<LineState> = {}): LineState => ({
  login: ME,
  bigWait: null,
  ...(places === undefined ? {} : { places }),
  ...over,
})

describe('why a queued review waits', () => {
  it('says nothing new with one place, and the owner’s own always gives way', () => {
    const jobs = [reading(1), job(2, { number: 1 }), job(3, mine)]
    for (const places of [undefined, 1]) {
      const state = line(places, { bigWait: { behind: 1, ids: [2] } })
      assert.deepEqual(waitingFacts(jobs[1] as QueuedJob, jobs, state), { own: false })
      assert.deepEqual(waitingFacts(jobs[2] as QueuedJob, jobs, state), { own: true })
    }
  })

  it('says a free place is waited for only once all places are taken', () => {
    const next = job(9)
    assert.deepEqual(waitingFacts(next, [reading(1), reading(2), next], line(3)), { own: false })
    assert.deepEqual(waitingFacts(next, [reading(1), reading(2), reading(3), next], line(3)), {
      own: false,
      waits: 'places',
    })
  })

  it('names a pull request under review before anything else', () => {
    const next = job(9, { number: 1 })
    assert.equal(waitingFacts(next, [reading(1), reading(2), next], line(2)).waits, 'same_pull')
  })

  it('names the big review only while that one is under review', () => {
    const next = job(9)
    const state = line(3, { bigWait: { behind: 1, ids: [9] } })
    assert.equal(waitingFacts(next, [reading(1), next], state).waits, 'big')
    assert.equal(waitingFacts(next, [reading(2), next], state).waits, undefined)
    // ended: the job is there, and no longer under review
    const ended = job(1, { state: 'done' })
    assert.equal(waitingFacts(next, [ended, next], state).waits, undefined)
    assert.equal(waitingFacts(job(8), [reading(1), job(8)], state).waits, undefined)
  })

  it('does not call a review a restart left behind big', () => {
    const next = job(9)
    const state = line(3, { bigWait: { behind: 1, ids: [9], left: true } })
    assert.equal(waitingFacts(next, [reading(1), next], state).waits, 'left')
  })

  it('says a failed job waits for the reviews beside it, only while one of them runs', () => {
    const next = job(9)
    const state = line(3, { restWait: [{ id: 9, beside: [1] }] })
    assert.equal(waitingFacts(next, [reading(1), next], state).waits, 'retry')
    assert.equal(waitingFacts(next, [reading(2), next], state).waits, undefined)
    for (const restWait of ['x', [null], [{ id: 9 }]]) {
      const odd = line(3, { restWait: restWait as never })
      assert.equal(waitingFacts(next, [reading(1), next], odd).waits, undefined)
    }
  })

  it('takes a stored value that is not the shape as no big review', () => {
    const next = job(9)
    for (const bigWait of [{ behind: 1 }, { ids: [9] }, 'x', 4]) {
      const state = line(3, { bigWait: bigWait as LineState['bigWait'] })
      assert.equal(waitingFacts(next, [reading(1), next], state).waits, undefined)
    }
  })

  it('says the owner’s own leaves a place free, without naming colleagues who are not waiting', () => {
    const next = job(9, mine)
    assert.deepEqual(waitingFacts(next, [reading(1, mine), next], line(2)), {
      own: false,
      waits: 'own_place',
    })
    assert.deepEqual(waitingFacts(next, [next], line(2)), { own: false })
  })

  it('says after your colleagues’ ones while a colleague waits', () => {
    const next = job(9, mine)
    assert.deepEqual(waitingFacts(next, [next, job(2)], line(2)), { own: true })
    assert.deepEqual(waitingFacts(next, [next, job(2, mine)], line(2)), { own: false })
  })
})

describe('what `next` says with several places', () => {
  const run = { action: 'run' } as const
  const full = { action: 'wait', until: null, reason: 'already-running' } as const

  it('says today’s words with one place, however many are under review', () => {
    for (const action of [run, full, { action: 'idle' } as const]) {
      assert.equal(
        describeNextAction(action, 'UTC', { running: 2, places: 1 }),
        describeNextAction(action, 'UTC'),
      )
    }
  })

  it('counts them of the places', () => {
    const say = (action: NextAction, running: number): string =>
      describeNextAction(action, 'UTC', { running, places: 3 })
    assert.equal(say(run, 0), 'ready to review the next pull request')
    assert.equal(say(run, 1), '1 of 3 reviews are running; ready to review the next pull request')
    assert.equal(say(full, 3), '3 of 3 reviews are running')
    assert.equal(
      say({ action: 'idle' }, 2),
      '2 of 3 reviews are running; nothing else is ready to start',
    )
    // a number lowered in config.toml while they run
    assert.equal(say(full, 4), '4 reviews are running')
  })
})

describe('the menu bar with several under review', () => {
  it('names how many in the spoken name, and one as before', () => {
    assert.equal(spokenName('reviewing', null, 0, 2), 'PRowlet, reviewing 2 pull requests')
    assert.equal(
      spokenName('needs-reviewing', null, 2, 3),
      'PRowlet, 2 need you, reviewing 3 pull requests',
    )
    assert.equal(spokenName('reviewing', null, 0, true), 'PRowlet, reviewing a pull request')
  })
})

describe('a review’s place in words', () => {
  it('adds why it waits, in the terminal UI', () => {
    assert.equal(
      reviewNowWords({ state: 'queued', place: 2, waits: 'big' }),
      'Queued for review · place 2 · waits for the big review now running',
    )
    assert.equal(reviewNowWords({ state: 'queued', place: 2 }), 'Queued for review · place 2')
  })

  it('carries the reason from the jobs only with several places', () => {
    const jobs = [
      reading(1),
      reading(2),
      job(3, { createdAt: 0, updatedAt: 0 } as Partial<QueuedJob>),
    ]
    const state = { login: ME, followUpReadyAt: null, ownHeldSince: {} }
    const at = (places?: number) =>
      reviewNow(jobs, 'acme/api', 3, null, undefined, { ...state, ...(places ? { places } : {}) })
    assert.deepEqual(at(), { state: 'queued', place: 1 })
    assert.deepEqual(at(2), { state: 'queued', place: 1, waits: 'places' })
  })
})
