// Every state of the owl end to end: facts in a real store, `prowlet menubar model --json`, the icon. Each pair of facts
// true at once is checked against the order of the states, for the applet of this build and for an older one, and so
// are the moments `refreshAt` names.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { APPROVED_SHOWN_MS, buildMenuModel } from '../../src/core/menubar-model.js'
import type { MenuModel } from '../../src/core/menubar-model.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { ConfigFile, Ports } from '../../src/core/ports.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'
import { health, inbox, item } from '../menubarFixtures.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const BASE = '[github]\naccount = "octo-owner"\n[repos."acme/api"]\n[schedule]\ntime_zone = "UTC"\n'
/** 21:00 is inside these hours; they end at 22:00. */
const QUIET = `${BASE}quiet_hours = "20:00-22:00"\n`

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

async function ask(config: string, args = ['--states', '2']): Promise<MenuModel> {
  const base = fakePorts({ clock: fixedClock(T0) })
  const file: ConfigFile = { kind: 'text', text: config }
  const ports: Ports = {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve(file),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      lock: { ...base.app.lock, inspect: () => Promise.resolve({ held: true as const, pid: 7 }) },
    },
  }
  const out: string[] = []
  const code = await main(
    ['menubar', 'model', '--json', ...args],
    { out: (text) => out.push(text), err: (text) => out.push(text) },
    ports,
    { version: '0' },
  )
  assert.equal(code, 0, out.join(''))
  return JSON.parse(out.join('')) as MenuModel
}

const NOTIFICATION: NewNotification = {
  kind: 'needs_you',
  jobId: null,
  repo: 'acme/api',
  number: 412,
  headSha: 'a'.repeat(40),
  title: 'Add retry to the uploader',
  summary: 'The pull request comes from a fork, so it needs your own review.',
  counts: null,
  reviewId: null,
  condition: null,
  episode: null,
  dry: false,
  createdAt: T0,
}

function notify(over: Partial<NewNotification>, sentAt: number): number {
  const id = store.raiseNotification({ ...NOTIFICATION, createdAt: sentAt, ...over })
  assert.notEqual(id, null)
  store.markSent(id as number, sentAt)
  return id as number
}

/** A job of the pull request, claimed: a review of it is running. */
function claimed(number: number): number {
  store.saveCheck(
    {
      repo: 'acme/api',
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0,
      fingerprint: null,
      detail: null,
    },
    {
      repo: 'acme/api',
      number,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      baseRef: 'main',
      title: 'Add retry to the uploader',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  const job = store.claimNext(T0)
  assert.ok(job !== undefined)
  return job.id
}

const approve = (at: number, jobId: number | null = null): number =>
  notify({ kind: 'approved', number: 31, summary: null, jobId }, at)

const usageLimit = (until: number) => ({
  until,
  hits: 1,
  relimits: 0,
  cleared: false,
  failedChecks: 0,
  at: T0 - MIN,
  scope: '',
  source: 'backoff' as const,
  resetText: null,
})

type Fact =
  'problem' | 'paused' | 'waiting' | 'needs' | 'approved' | 'reviewing' | 'retrying' | 'quiet'

/** Puts one fact into the store; `quiet` is a setting, given with the config. */
const FACTS: Record<Fact, () => void> = {
  problem: () => store.patchState({ adminPause: { at: T0 - MIN } }),
  paused: () => store.patchState({ paused: true, pausedAt: T0 - MIN, pausedFor: null }),
  waiting: () => store.patchState({ usageLimit: usageLimit(T0 + HOUR) }),
  needs: () => void notify({}, T0 - HOUR),
  approved: () => void approve(T0 - 10_000),
  reviewing: () => void claimed(7),
  retrying: () =>
    store.patchState({ lastFailure: { kind: 'network', message: 'no network', at: T0 - MIN } }),
  quiet: () => undefined,
}

async function icons(...facts: Fact[]): Promise<[string, string]> {
  for (const fact of facts) FACTS[fact]()
  const config = facts.includes('quiet') ? QUIET : BASE
  const now = await ask(config)
  const before = await ask(config, [])
  assert.equal(now.version, 2)
  assert.equal(before.version, 1)
  assert.equal('refreshAt' in before, false)
  return [now.icon, before.icon]
}

describe('each state, from stored facts', () => {
  // facts, the icon, the icon an older applet is answered with
  const single: [Fact[], string, string][] = [
    [[], 'idle', 'idle'],
    [['needs'], 'needs', 'needs'],
    [['reviewing'], 'reviewing', 'reviewing'],
    [['needs', 'reviewing'], 'needs-reviewing', 'needs'],
    [['waiting'], 'waiting', 'paused'],
    [['retrying'], 'retrying', 'idle'],
    [['quiet'], 'quiet', 'idle'],
    [['approved'], 'approved', 'idle'],
    [['paused'], 'paused', 'paused'],
    [['problem'], 'problem', 'problem'],
  ]
  for (const [facts, icon, older] of single) {
    it(`${facts.join(' and ') || 'nothing'}: ${icon}`, async () => {
      assert.deepEqual(await icons(...facts), [icon, older])
    })
  }

  // every pair of the facts, the icon, the icon an older applet is answered with
  const pairs: [Fact, Fact, string, string][] = [
    ['problem', 'paused', 'problem', 'problem'],
    ['problem', 'waiting', 'problem', 'problem'],
    ['problem', 'needs', 'problem', 'problem'],
    ['problem', 'approved', 'problem', 'problem'],
    ['problem', 'reviewing', 'problem', 'problem'],
    ['problem', 'retrying', 'problem', 'problem'],
    ['problem', 'quiet', 'problem', 'problem'],
    ['paused', 'waiting', 'paused', 'paused'],
    ['paused', 'needs', 'paused', 'paused'],
    ['paused', 'approved', 'paused', 'paused'],
    ['paused', 'reviewing', 'paused', 'paused'],
    ['paused', 'retrying', 'paused', 'paused'],
    ['paused', 'quiet', 'paused', 'paused'],
    ['waiting', 'needs', 'waiting', 'paused'],
    ['waiting', 'approved', 'waiting', 'paused'],
    ['waiting', 'reviewing', 'waiting', 'paused'],
    ['waiting', 'retrying', 'waiting', 'paused'],
    ['waiting', 'quiet', 'waiting', 'paused'],
    ['needs', 'approved', 'needs', 'needs'],
    ['needs', 'reviewing', 'needs-reviewing', 'needs'],
    ['needs', 'retrying', 'needs', 'needs'],
    ['needs', 'quiet', 'needs', 'needs'],
    ['approved', 'reviewing', 'approved', 'reviewing'],
    ['approved', 'retrying', 'approved', 'idle'],
    ['approved', 'quiet', 'approved', 'idle'],
    ['reviewing', 'retrying', 'reviewing', 'reviewing'],
    ['reviewing', 'quiet', 'reviewing', 'reviewing'],
    ['retrying', 'quiet', 'retrying', 'idle'],
  ]
  it('lists every pair of facts once', () => {
    const count = Object.keys(FACTS).length
    assert.equal(new Set(pairs.map(([a, b]) => `${a} ${b}`)).size, (count * (count - 1)) / 2)
  })
  for (const [a, b, icon, older] of pairs) {
    it(`${a} and ${b}: ${icon}`, async () => {
      assert.deepEqual(await icons(a, b), [icon, older])
    })
  }

  it('is paused, not waiting, when PRowlet paused itself: that lasts until the owner resumes it', async () => {
    store.patchState({ paused: true, pausedAt: T0 - MIN, pausedFor: 'usage-limit' })
    const model = await ask(BASE)
    assert.equal(model.icon, 'paused')
    assert.equal(model.spoken, 'PRowlet, paused, usage limit reached')
    assert.equal(model.refreshAt, null)
    assert.equal((await ask(BASE, [])).spoken, 'PRowlet, paused, usage limit reached')
  })

  it('tries again for a throttle and for the request reserve too', async () => {
    store.patchState({ throttle: { streak: 1, until: T0 + 5 * MIN } })
    assert.equal((await ask(BASE)).icon, 'retrying')
    store.patchState({
      throttle: null,
      requestReserve: { until: T0 + 5 * MIN, remaining: 1, limit: 10, budget: null },
    })
    assert.equal((await ask(BASE)).icon, 'retrying')
  })

  it('names each new state for a screen reader, and keeps the older names for an older applet', async () => {
    const spoken = async (config: string, args?: string[]): Promise<string> =>
      (await ask(config, args)).spoken
    assert.equal(await spoken(QUIET), 'PRowlet, quiet hours')
    assert.equal(await spoken(QUIET, []), 'PRowlet, all clear')
    FACTS.retrying()
    assert.equal(await spoken(BASE), 'PRowlet, GitHub unreachable, retrying')
    assert.equal(await spoken(BASE, []), 'PRowlet, all clear')
    FACTS.approved()
    assert.equal(await spoken(BASE), 'PRowlet, just approved a pull request')
    assert.equal(await spoken(BASE, []), 'PRowlet, all clear')
  })

  it('says until when quiet hours last, unless a review is under way', async () => {
    const first = async (): Promise<string> => {
      const row = (await ask(QUIET)).rows[0]
      return row?.kind === 'item' ? row.title : ''
    }
    assert.equal(await first(), 'Quiet hours until 22:00')
    FACTS.reviewing()
    assert.equal(await first(), 'Reviewing acme/api #7')
  })

  it('writes the date for quiet hours that end on another day', async () => {
    const row = (await ask(`${BASE}quiet_hours = "20:00-07:00"\n`)).rows[0]
    assert.equal(row?.kind === 'item' && row.title, 'Quiet hours until 2026-11-26 07:00')
  })

  it('takes no other words after model', async () => {
    for (const args of [['--states', '1'], ['--states', '3'], ['--states'], ['--all']]) {
      const out: string[] = []
      const code = await main(
        ['menubar', 'model', '--json', ...args],
        { out: (text) => out.push(text), err: (text) => out.push(text) },
        fakePorts(),
        { version: '0' },
      )
      assert.equal(code, 2, args.join(' '))
    }
  })
})

describe('just approved', () => {
  it('lasts one minute from when the approval was given', async () => {
    for (const [ago, icon] of [
      [0, 'approved'],
      [APPROVED_SHOWN_MS - 1, 'approved'],
      [APPROVED_SHOWN_MS, 'idle'],
      [-1000, 'idle'],
    ] as const) {
      store.close()
      store = await openWatchStore(':memory:')
      approve(T0 - ago)
      assert.equal((await ask(BASE)).icon, icon, `${ago} ms ago`)
    }
  })

  it('counts from the approval, not from a notification that went out late', async () => {
    const id = store.raiseNotification({
      ...NOTIFICATION,
      kind: 'approved',
      number: 31,
      summary: null,
      createdAt: T0 - 9 * HOUR,
    })
    store.markSent(id as number, T0 - 5000)
    assert.equal((await ask(BASE)).icon, 'idle')
  })

  it('is not said of an approval that was withdrawn, a forgotten outcome included', async () => {
    const jobId = claimed(31)
    approve(T0 - 10_000, jobId)
    assert.equal((await ask(BASE)).icon, 'approved')
    store.markApprovalSettled(jobId, T0 - 5000)
    store.forgetOutcomes('acme/api', 31, T0 - 4000)
    assert.equal(store.isApprovalSettled(jobId), true)
    // the job the approval hangs on is still under review, which is what is left to show
    assert.equal((await ask(BASE)).icon, 'reviewing')
  })

  it('still counts an earlier approval of the same minute that stands', async () => {
    const jobId = claimed(31)
    approve(T0 - 30_000)
    approve(T0 - 10_000, jobId)
    store.markApprovalSettled(jobId, T0 - 5000)
    const model = await ask(BASE)
    assert.equal(model.icon, 'approved')
    assert.equal(model.refreshAt, (T0 + 30_000) / 1000)
  })
})

describe('refreshAt', () => {
  const at = async (config = BASE): Promise<number | null | undefined> =>
    (await ask(config)).refreshAt

  it('is null when the answer only changes because something is written', async () => {
    FACTS.needs()
    assert.equal(await at(), null)
  })

  it('names the end of the approval minute, rounded up to a whole second', async () => {
    approve(T0 - 10_500)
    assert.equal(await at(), T0 / 1000 + 50)
  })

  it('names the end of quiet hours, and their next start outside them', async () => {
    assert.equal(await at(QUIET), (T0 + HOUR) / 1000)
    assert.equal(await at(`${BASE}quiet_hours = "23:00-02:00"\n`), (T0 + 2 * HOUR) / 1000)
  })

  it('names the next check of a usage-limit wait, and its end when no check comes before', async () => {
    store.patchState({ usageLimit: usageLimit(T0 + 3 * HOUR + 1) })
    assert.equal(await at(), (T0 + 14 * MIN) / 1000)
    store.patchState({ usageLimit: { ...usageLimit(T0 + 3 * HOUR + 1), failedChecks: 1 } })
    assert.equal(await at(), (T0 + 3 * HOUR) / 1000 + 1)
  })

  it('names the earliest of several', async () => {
    store.patchState({ usageLimit: usageLimit(T0 + 3 * HOUR) })
    assert.equal(await at(QUIET), (T0 + HOUR) / 1000)
    store.patchState({ throttle: { streak: 1, until: T0 + 30 * MIN } })
    assert.equal(await at(QUIET), (T0 + 30 * MIN) / 1000)
    approve(T0 - 10_000)
    assert.equal(await at(QUIET), (T0 + 50_000) / 1000)
  })

  it('never names a moment that has passed or is now', () => {
    const past = '2026-12-09T09:00:00.000Z'
    const now = '2026-12-09T10:00:00.000Z'
    const model = buildMenuModel({
      inbox: {
        ...inbox({ recent: [item({ number: 1, kind: 'approved', at: past })] }),
        health: health({
          quietHours: { until: now },
          usageLimit: { until: past },
          throttle: { until: past },
        }),
      },
      windowEnabled: true,
      dailyCap: null,
      quietStartsAt: Date.parse(past),
    })
    assert.equal(model.refreshAt, null)
  })
})
