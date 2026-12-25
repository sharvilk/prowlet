// What the views say about the owner's own pull requests in the queue: they give way, and the place numbers say so.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { main } from '../../src/core/cli.js'
import { decide, describeNextAction, DEFAULT_SCHEDULE } from '../../src/core/scheduler.js'
import { reviewNowWords } from '../../src/core/tui-render.js'
import { reviewNow } from '../../src/core/views.js'
import type { Ports } from '../../src/core/ports.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'
import { OWNER, sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-09T10:05:00Z')
const MIN = 60_000
const WORDS = "your own, after your colleagues' ones"
const CONFIG = `[github]\naccount = "${OWNER}"\n[watch]\nallow = "all"\nown_pull_requests = "private"\n`

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER, teamIds: [] })
})
afterEach(() => store.close())

function put(number: number, author: string, age: number): void {
  const at = T0 - age * MIN
  const job: NewJob = {
    repo: 'acme/api',
    number,
    headSha: sha(number),
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: 't',
    author,
    via: 'user',
    state: 'queued',
    source: 'search',
  }
  store.saveCheck(
    {
      repo: 'acme/api',
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: at,
      fingerprint: null,
      detail: null,
    },
    job,
  )
}

function ports(): Ports {
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: CONFIG }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      lock: { ...base.app.lock, inspect: () => Promise.resolve({ held: false as const }) },
      cloneStoreBytes: () => Promise.resolve(0),
      sessions: () => ({ detect: () => Promise.resolve('closed' as const) }),
    },
  }
}

async function run(...argv: string[]): Promise<string> {
  const out: string[] = []
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => out.push(t) }, ports(), {
    version: '0',
  })
  assert.equal(code, 0, out.join(''))
  return out.join('')
}

const place = (number: number, waits = new Map<number, number>()) =>
  reviewNow(
    store.listJobs(['queued']),
    'acme/api',
    number,
    null,
    { until: waits, now: T0 },
    store.getState(),
  )

describe('the place in line of your own pull request', () => {
  it('comes after every colleague, however long it has waited', () => {
    put(1, OWNER, 60)
    put(2, 'sam-author', 1)
    assert.deepEqual(place(2), { state: 'queued', place: 1 })
    assert.deepEqual(place(1), { state: 'queued', place: 2, own: true })
  })

  it('comes after a colleague whose head is about to stand still, before one further off', () => {
    put(1, OWNER, 60)
    put(2, 'sam-author', 1)
    const id = store.listJobs(['queued']).find((j) => j.number === 2)?.id ?? 0
    assert.equal((place(1, new Map([[id, T0 + 5 * MIN]])) as { place: number }).place, 2)
    assert.equal((place(1, new Map([[id, T0 + 40 * MIN]])) as { place: number }).place, 1)
  })

  it('says why in words, in the terminal and the window', async () => {
    const review = { state: 'queued', place: 2, own: true } as const
    assert.equal(reviewNowWords(review), `Queued for review · place 2 · ${WORDS}`)
    const folder = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
    const render = (await import(pathToFileURL(join(folder, 'render.js')).href)) as {
      reviewWords(r: unknown): string
      againWords(r: unknown): string
    }
    assert.equal(render.reviewWords(review), `Queued for review · place 2 · ${WORDS}`)
    assert.equal(render.againWords(review), `Queued again · place 2 · ${WORDS}`)
  })
})

describe('when only your own wait', () => {
  it('the next step is not "nothing is waiting"', () => {
    const idle = decide({
      now: T0,
      config: { ...DEFAULT_SCHEDULE, timeZone: 'UTC' },
      queued: 0,
      ownWaiting: 1,
      running: false,
      paused: false,
      reviewsToday: 0,
      usagePause: null,
      interactive: 'closed',
    })
    assert.equal(describeNextAction(idle, 'UTC'), `waiting: ${WORDS}`)
  })

  it('`status` says what is waited for when none of them may start yet', async () => {
    put(1, OWNER, 60)
    // as a claim leaves it once it has held this one back
    store.patchState({ followUpReadyAt: T0 + 5 * MIN, ownHeldSince: { 'acme/api#1': T0 } })
    assert.match(await run('status'), new RegExp(`next +waiting: ${WORDS}`))
  })

  it('`queue` and `status` say it on their rows', async () => {
    put(1, OWNER, 60)
    put(2, 'sam-author', 1)
    const rows = (await run('queue')).split('\n')
    assert.match(rows.find((l) => l.includes('#1 ')) ?? '', new RegExp(WORDS))
    assert.doesNotMatch(rows.find((l) => l.includes('#2 ')) ?? '', /your own/)
    assert.match(await run('status'), new RegExp(`acme/api#1  ${WORDS}`))
  })
})
