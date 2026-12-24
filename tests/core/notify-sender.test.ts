// The outbox, the sender and the reminders: a real in-memory state database, a fake notifier, a
// scripted GitHub and an injected clock. Nothing here sends anything real.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  MAX_SUMMARY_CHARS,
  accountMismatchNotification,
  needsYouNotification,
  noFindingsNotification,
  publisherNotification,
  raisePublisherEvent,
} from '../../src/core/notifications.js'
import type { NewNotification, NotifiedJob, PublisherEvent } from '../../src/core/notifications.js'
import {
  MAX_SEND_ATTEMPTS,
  MAX_TOUCH_READS,
  RETRY_AFTER_MS,
  SEND_LIMIT_MS,
  SWEEP_EARLY_MS,
  SWEEP_EARLY_WINDOW_MS,
  SWEEP_LATE_MS,
  TOUCH_RETRY_MS,
  createSender,
} from '../../src/core/notifySender.js'
import { DEFAULT_HEADLINE_STYLE } from '../../src/core/notifyEvent.js'
import type { HeadlineStyle, NotifyEvent, NotifyResult } from '../../src/core/notifyEvent.js'
import type { Sleeper } from '../../src/core/ports.js'
import { REMINDER_AFTER_MS } from '../../src/core/reminder.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock, idleDeadlines } from '../fakes.js'
import { raiseBreakerAlert, raiseCondition } from '../../src/core/command-turn.js'
import type { State } from '../../src/core/command-common.js'
import { FakeGithub, json } from '../fake-github.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const HEAD = 'a'.repeat(40)
const SENT: NotifyResult[] = [{ channel: 'webhook', status: 'sent' }]

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const job = (n = 1): NotifiedJob => ({
  jobId: n,
  repo: 'acme/api',
  number: n,
  headSha: HEAD,
  title: `Pull request ${n}`,
})

function rig(headline: () => HeadlineStyle = () => DEFAULT_HEADLINE_STYLE) {
  const clock = fixedClock(T0)
  const gh = new FakeGithub()
  const sent: NotifyEvent[] = []
  const state = {
    send: (_e: NotifyEvent): Promise<NotifyResult[]> => Promise.resolve(SENT),
    deadlines: idleDeadlines as Sleeper,
  }
  const stop = new AbortController()
  const sender = createSender({
    store,
    notifier: {
      send: (event) => {
        sent.push(event)
        return state.send(event)
      },
    },
    headline,
    github: gh,
    clock,
    deadlines: { sleep: (ms, signal) => state.deadlines.sleep(ms, signal) },
    stop: stop.signal,
  })
  const pass = async (): Promise<void> => {
    sender.kick()
    await sender.settled()
  }
  return { clock, gh, sent, state, stop, sender, pass }
}

const kinds = (sent: NotifyEvent[]): string[] => sent.map((e) => e.kind)
const draft = (n = 1, over: Partial<PublisherEvent> = {}): PublisherEvent => ({
  kind: 'draft_ready',
  job: job(n),
  reviewId: '555',
  dry: false,
  ...over,
})

/** GitHub as it is while nobody has touched the pull request and the review is still pending. */
const untouched = (gh: FakeGithub, n = 1): void => {
  gh.on(
    `/repos/acme/api/pulls/${n}$`,
    json(200, { state: 'open', merged: false, head: { sha: HEAD } }),
  )
  gh.on(`/repos/acme/api/pulls/${n}/reviews/555`, json(200, { id: 555, state: 'PENDING' }))
}

describe('what the publisher raises (a fake caller of the hook)', () => {
  it('sends draft_ready, needs_you and approved with the pull request, its address, the counts and the summary', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1, { counts: { major: 1, nit: 2 } }), T0)
    raisePublisherEvent(store, draft(2, { kind: 'needs_you', summary: 'touches auth' }), T0)
    raisePublisherEvent(store, draft(3, { kind: 'approved' }), T0)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['draft_ready', 'needs_you', 'approved'])
    assert.deepEqual(r.sent[0], {
      kind: 'draft_ready',
      repo: 'acme/api',
      number: 1,
      title: 'Pull request 1',
      url: 'https://github.com/acme/api/pull/1',
      counts: { major: 1, nit: 2 },
    })
    assert.equal(r.sent[1]?.summary, 'touches auth')
    assert.equal(store.countUnsent(), 0)
  })

  it('keeps the review id only when it is digits, so it can never shape a request path', () => {
    assert.equal(publisherNotification(draft(1, { reviewId: '555' }), T0).reviewId, '555')
    for (const bad of ['', '5/../x', '55a', '1'.repeat(16), '-1']) {
      assert.throws(
        () => publisherNotification(draft(1, { reviewId: bad }), T0),
        /^Error: the pending review has no usable id, so no notification was recorded$/,
      )
      assert.throws(() => raisePublisherEvent(store, draft(1, { reviewId: bad }), T0))
    }
    assert.equal(store.countUnsent(), 0, 'a refused id writes no row')
  })

  it('cuts a list of clauses at a clause boundary and says there is more', () => {
    const clauses = [
      'whether the pull request has a merge conflict could not be read',
      'a check result was not one PRowlet recognises',
      'the base branch has merge rules PRowlet cannot check',
      'whether the branch is behind its base could not be read',
      'whether the base requires an up-to-date branch could not be read',
    ]
    const whole = `Not approved because: ${clauses.join('; ')}.`
    assert.ok(whole.length > MAX_SUMMARY_CHARS, 'the five-limit case is over the limit')
    const row = publisherNotification(draft(1, { summary: whole }), T0)
    const kept = clauses.slice(0, 4)
    assert.equal(row.summary, `Not approved because: ${kept.join('; ')}; and more.`)
    assert.ok((row.summary ?? '').length <= MAX_SUMMARY_CHARS)
    const fits = `Not approved because: ${clauses.slice(0, 3).join('; ')}.`
    assert.equal(publisherNotification(draft(1, { summary: fits }), T0).summary, fits)
  })

  it('a list of one very long clause is still cut at the limit', () => {
    const row = publisherNotification(
      draft(1, { summary: `Not approved because: ${'y'.repeat(400)}.` }),
      T0,
    )
    assert.equal(row.summary?.length, MAX_SUMMARY_CHARS)
  })

  it('caps the stored summary', () => {
    const row = publisherNotification(draft(1, { summary: 'x'.repeat(5000) }), T0)
    assert.equal(row.summary?.length, MAX_SUMMARY_CHARS)
  })

  it('writes the same row twice only for different episodes: a condition is raised once', () => {
    const row: NewNotification = {
      ...noFindingsNotification(job(), T0, false),
      kind: 'needs_you',
      episode: 'breaker:1',
    }
    assert.equal(typeof store.raiseNotification(row), 'number')
    assert.equal(store.raiseNotification(row), null)
    assert.equal(store.countUnsent(), 1)
  })
})

describe('sending, off the loop', () => {
  it('records notifiedAt, and a restart sends nothing twice', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    assert.equal(r.sent.length, 1)
    assert.equal(store.listWaiting(T0)[0]?.notifiedAt, T0)
    const again = rig() // a new process over the same database
    await again.pass()
    await again.pass()
    assert.equal(again.sent.length, 0)
  })

  it('kick returns at once while a send is slow, and one more kick during it does not start a second send', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    let release: (() => void) | undefined
    r.state.send = () =>
      new Promise((resolve) => {
        release = () => resolve(SENT)
      })
    r.sender.kick()
    r.sender.kick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(r.sent.length, 1)
    assert.equal(store.countUnsent(), 1, 'still waiting while the send is out')
    release?.()
    await r.sender.settled()
    assert.equal(store.countUnsent(), 0)
    assert.equal(r.sent.length, 1)
  })

  it('a send that outlives its limit stays unsent and is tried again after the retry wait', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    const limits: number[] = []
    r.state.deadlines = {
      sleep: (ms) => {
        limits.push(ms)
        return Promise.resolve()
      },
    }
    r.state.send = () => new Promise(() => undefined)
    await r.pass()
    assert.deepEqual(limits, [SEND_LIMIT_MS])
    assert.equal(store.countUnsent(), 1)
    await r.pass()
    assert.equal(r.sent.length, 1, 'not again before the retry wait')
    r.clock.set(T0 + RETRY_AFTER_MS)
    r.state.deadlines = idleDeadlines
    r.state.send = () => Promise.resolve(SENT)
    await r.pass()
    assert.equal(r.sent.length, 2)
    assert.equal(store.countUnsent(), 0)
  })

  it('gives up after three failed tries, with a history line and no more sends', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    r.state.send = () =>
      Promise.resolve([
        { channel: 'webhook', status: 'failed', error: { kind: 'http_status', status: 500 } },
      ])
    for (let n = 0; n < MAX_SEND_ATTEMPTS + 2; n++) {
      await r.pass()
      r.clock.set(r.clock.now() + RETRY_AFTER_MS)
    }
    assert.equal(r.sent.length, MAX_SEND_ATTEMPTS)
    assert.equal(store.countUnsent(), 0)
    const line = store.listEvents(5).find((e) => e.kind === 'notification')
    assert.equal(
      line?.detail,
      'a draft ready notification could not be sent; gave up after 3 tries',
    )
  })

  it('counts the notifications it gave up on, and a sent one is not counted', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    r.state.send = () =>
      Promise.resolve([{ channel: 'webhook', status: 'failed', error: { kind: 'timeout' } }])
    for (let n = 0; n < MAX_SEND_ATTEMPTS; n++) {
      await r.pass()
      r.clock.set(r.clock.now() + RETRY_AFTER_MS)
    }
    assert.equal(store.countGivenUp(MAX_SEND_ATTEMPTS), 1)
    r.state.send = () => Promise.resolve(SENT)
    raisePublisherEvent(store, draft(2), T0)
    await r.pass()
    assert.equal(store.countGivenUp(MAX_SEND_ATTEMPTS), 1)
  })

  it('a notifier that throws against its contract is a failed try, never a crash', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    r.state.send = () => Promise.reject(new Error('boom'))
    await r.pass()
    assert.equal(store.countUnsent(), 1)
  })

  it('one channel sending is a sent notification; no channel to send to is handled, not retried', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    r.state.send = () =>
      Promise.resolve([
        { channel: 'macos', status: 'sent' },
        { channel: 'webhook', status: 'failed', error: { kind: 'timeout' } },
      ])
    await r.pass()
    assert.equal(store.countUnsent(), 0)
    raisePublisherEvent(store, draft(2), T0)
    r.state.send = () =>
      Promise.resolve([{ channel: 'macos', status: 'unavailable', reason: 'not macOS' }])
    await r.pass()
    assert.equal(store.countUnsent(), 0)
    await r.pass()
    assert.equal(r.sent.length, 2)
  })

  it('a stop request during a send ends the pass at once and leaves the row unsent for the next start', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    raisePublisherEvent(store, draft(2), T0)
    r.state.send = () => new Promise(() => undefined)
    r.sender.kick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(r.sent.length, 1)
    r.stop.abort()
    await r.sender.settled()
    assert.equal(r.sent.length, 1, 'the second row was not started')
    assert.equal(store.countUnsent(), 2)
    const restarted = rig()
    await restarted.pass()
    assert.equal(restarted.sent.length, 2)
  })

  it('a dry row is recorded and never sent, and is not counted as unsent', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1, { dry: true }), T0)
    await r.pass()
    assert.equal(r.sent.length, 0)
    assert.equal(store.countUnsent(), 0)
  })
})

describe('one channel delivering while the other does not', () => {
  const macosOnly: NotifyResult[] = [
    { channel: 'macos', status: 'sent' },
    { channel: 'webhook', status: 'failed', error: { kind: 'timeout' } },
  ]

  it('counts the failed channel in the state and writes one history line per episode', async () => {
    const r = rig()
    r.state.send = () => Promise.resolve(macosOnly)
    for (let n = 1; n <= 3; n++) raisePublisherEvent(store, draft(n), T0)
    await r.pass()
    assert.equal(store.countUnsent(), 0, 'still counted as sent')
    assert.deepEqual(store.getState().notifyFailures, {
      webhook: { count: 3, firstAt: T0, lastAt: T0 },
    })
    const lines = store.listEvents(20).filter((e) => e.kind === 'notification')
    assert.equal(lines.length, 1)
    assert.match(lines[0]?.detail ?? '', /^the webhook did not take a draft ready notification/)
  })

  it('drops the count of a channel that is no longer in the results (switched off in config)', async () => {
    const r = rig()
    store.patchState({
      notifyFailures: {
        webhook: { count: 4, firstAt: 1_000, lastAt: 2_000 },
        macos: { count: 1, firstAt: 1_000, lastAt: 2_000 },
      },
    })
    r.state.send = () => Promise.resolve([{ channel: 'macos', status: 'sent' }])
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    assert.deepEqual(store.getState().notifyFailures, {})
  })

  it('drops every count when all channels are switched off, though the row has nothing to send to', async () => {
    const r = rig()
    store.patchState({ notifyFailures: { webhook: { count: 4, firstAt: 1_000, lastAt: 2_000 } } })
    r.state.send = () => Promise.resolve([])
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    assert.equal(store.countUnsent(), 0)
    assert.deepEqual(store.getState().notifyFailures, {})
  })

  it('names the macOS channel in its history line', async () => {
    const r = rig()
    r.state.send = () =>
      Promise.resolve([
        { channel: 'webhook', status: 'sent' },
        { channel: 'macos', status: 'failed', error: { kind: 'timeout', message: 'x' } },
      ])
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    const lines = store.listEvents(20).filter((e) => e.kind === 'notification')
    assert.match(lines[0]?.detail ?? '', /^macOS notifications did not take a draft ready/)
  })

  it('marks the row sent before noting a channel, so a state write that throws sends it once', async () => {
    const clock = fixedClock(T0)
    const sent: NotifyEvent[] = []
    const broken = new Proxy(store, {
      get(target, key) {
        if (key === 'patchState') {
          return () => {
            throw new Error('database is locked')
          }
        }
        const value = Reflect.get(target, key) as unknown
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value
      },
    })
    const sender = createSender({
      store: broken,
      notifier: {
        send: (event) => {
          sent.push(event)
          return Promise.resolve(macosOnly)
        },
      },
      headline: () => DEFAULT_HEADLINE_STYLE,
      github: new FakeGithub(),
      clock,
      deadlines: idleDeadlines,
      stop: new AbortController().signal,
    })
    raisePublisherEvent(store, draft(1), T0)
    for (let n = 0; n < 3; n++) {
      sender.kick()
      await sender.settled()
      clock.set(clock.now() + RETRY_AFTER_MS)
    }
    assert.equal(sent.length, 1)
    assert.equal(store.countUnsent(), 0)
  })

  it('clears the count when the channel sends again, and a new episode writes a new line', async () => {
    const r = rig()
    r.state.send = () => Promise.resolve(macosOnly)
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    r.state.send = () =>
      Promise.resolve([
        { channel: 'macos', status: 'sent' },
        { channel: 'webhook', status: 'sent' },
      ])
    raisePublisherEvent(store, draft(2), T0)
    await r.pass()
    assert.deepEqual(store.getState().notifyFailures, {})
    r.state.send = () => Promise.resolve(macosOnly)
    raisePublisherEvent(store, draft(3), T0)
    await r.pass()
    assert.equal(store.listEvents(20).filter((e) => e.kind === 'notification').length, 2)
  })

  it('a channel that is merely unavailable is not a failure', async () => {
    const r = rig()
    r.state.send = () =>
      Promise.resolve([
        { channel: 'macos', status: 'unavailable', reason: 'not macOS' },
        { channel: 'webhook', status: 'sent' },
      ])
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    assert.deepEqual(store.getState().notifyFailures, {})
  })
})

describe('reminders', () => {
  it('a slow GitHub read for a reminder does not delay a due send', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    r.clock.set(T0 + 5 * 3_600_000)
    r.gh.get = () => new Promise(() => undefined)
    raisePublisherEvent(store, draft(2, { kind: 'needs_you' }), r.clock.now())
    r.sender.kick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(kinds(r.sent), ['draft_ready', 'needs_you'], 'sent while the read hangs')
    assert.equal(store.countUnsent(), 0)
    r.stop.abort()
    await r.sender.settled()
  })

  it('a stop request during a reminder read ends the pass at once', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    r.clock.set(T0 + 5 * 3_600_000)
    let asked: AbortSignal | undefined
    r.gh.get = (_path, options) => {
      asked = options?.signal
      return new Promise(() => undefined)
    }
    r.sender.kick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(asked, 'the stop signal travels with the read')
    r.stop.abort()
    await r.sender.settled()
    assert.equal(store.listWaiting(r.clock.now()).length, 1, 'nothing was decided about the item')
  })

  it('a notification given up on, or with no channel to send to, gets no reminder', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1), T0)
    r.state.send = () =>
      Promise.resolve([{ channel: 'macos', status: 'unavailable', reason: 'not macOS' }])
    await r.pass()
    raisePublisherEvent(store, draft(2), T0)
    r.state.send = () =>
      Promise.resolve([
        { channel: 'webhook', status: 'failed', error: { kind: 'http_status', status: 500 } },
      ])
    for (let n = 0; n < MAX_SEND_ATTEMPTS; n++) {
      await r.pass()
      r.clock.set(r.clock.now() + RETRY_AFTER_MS)
    }
    assert.equal(store.countUnsent(), 0)
    r.clock.set(T0 + 9 * 3_600_000)
    await r.pass()
    assert.deepEqual(
      kinds(r.sent).filter((k) => k === 'reminder'),
      [],
      'no reminder went out',
    )
    assert.deepEqual(store.listWaiting(r.clock.now()), [])
  })

  it('sends one reminder at four hours, not before, and never a second', async () => {
    const r = rig()
    untouched(r.gh)
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['draft_ready'])
    r.clock.set(T0 + REMINDER_AFTER_MS - 1)
    await r.pass()
    assert.deepEqual(r.gh.calls, [], 'nothing is read from GitHub before an item is due')
    r.clock.set(T0 + REMINDER_AFTER_MS)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['draft_ready', 'reminder'])
    assert.equal(r.sent[1]?.url, 'https://github.com/acme/api/pull/1')
    for (const hours of [5, 9, 30]) {
      r.clock.set(T0 + hours * 3_600_000)
      await r.pass()
    }
    assert.deepEqual(kinds(r.sent), ['draft_ready', 'reminder'])
  })

  it('reminds once about an account notice while the mismatch stands, and never once a pass has worked', async () => {
    const still = rig()
    store.patchState({ lastFailure: { kind: 'account_mismatch', message: '', at: T0 } })
    store.raiseNotification(accountMismatchNotification('octo-owner', T0, false))
    await still.pass()
    assert.deepEqual(kinds(still.sent), ['needs_you'])
    assert.equal(still.sent[0]?.repo, 'prowlet')
    still.clock.set(T0 + REMINDER_AFTER_MS)
    await still.pass()
    assert.deepEqual(kinds(still.sent), ['needs_you', 'reminder'])
    assert.deepEqual(still.gh.calls, [], 'the state database answers; GitHub is not asked')
  })

  it('writes the reminder with the headline setting in force', async () => {
    const summaryOf = async (r: ReturnType<typeof rig>, n: number): Promise<string | undefined> => {
      store.raiseNotification(needsYouNotification(job(n), 'Left to you.', r.clock.now(), false))
      await r.pass()
      untouched(r.gh, n)
      r.clock.set(r.clock.now() + REMINDER_AFTER_MS)
      await r.pass()
      return r.sent.find((event) => event.kind === 'reminder')?.summary
    }
    assert.equal(
      await summaryOf(
        rig(() => 'needs_you'),
        1,
      ),
      'Needs you, untouched for 4 hours',
    )
    assert.equal(
      await summaryOf(
        rig(() => 'reason_only'),
        2,
      ),
      'Left to you, untouched for 4 hours',
    )
  })

  for (const kind of ['account_mismatch', 'account_unavailable'] as const) {
    it(`reads nothing from GitHub while the last pass failed as ${kind}, still sends what is recorded, and reads again once a pass works`, async () => {
      const r = rig()
      untouched(r.gh)
      raisePublisherEvent(store, draft(1, { kind: 'needs_you' }), T0)
      await r.pass()
      store.patchState({ lastFailure: { kind, message: '', at: T0 } })
      r.clock.set(T0 + 5 * 3_600_000)
      await r.pass()
      assert.deepEqual(kinds(r.sent), ['needs_you'], `${kind}: no reminder, which needs a read`)
      assert.deepEqual(r.gh.calls, [], `${kind}: GitHub is not asked`)
      raisePublisherEvent(store, draft(2, { kind: 'approved' }), T0 + 5 * 3_600_000)
      await r.pass()
      assert.deepEqual(kinds(r.sent), ['needs_you', 'approved'], `${kind}: a recorded one goes out`)
      assert.deepEqual(r.gh.calls, [])
      store.patchState({ lastFailure: null })
      await r.pass()
      assert.deepEqual(kinds(r.sent), ['needs_you', 'approved', 'reminder'])
      assert.ok(r.gh.calls.length > 0, 'it reads again')
    })
  }

  it('sweeps nothing from GitHub while the last pass failed on the account', async () => {
    const r = rig()
    untouched(r.gh)
    store.raiseNotification(noFindingsNotification(job(2), T0, false))
    raisePublisherEvent(store, draft(1, { kind: 'needs_you' }), T0)
    await r.pass()
    store.patchState({ lastFailure: { kind: 'account_mismatch', message: '', at: T0 } })
    r.gh.clear()
    r.clock.set(T0 + 30 * 3_600_000)
    await r.pass()
    r.clock.set(T0 + 60 * 3_600_000)
    await r.pass()
    assert.deepEqual(r.gh.calls, [])
  })

  it('does not remind about an account notice once the mismatch has cleared', async () => {
    const r = rig()
    store.patchState({ lastFailure: { kind: 'account_mismatch', message: '', at: T0 } })
    store.raiseNotification(accountMismatchNotification('octo-owner', T0, false))
    await r.pass()
    store.patchState({ lastFailure: null })
    r.clock.set(T0 + 5 * 3_600_000)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['needs_you'])
  })

  it('reminds about needs_you, but never about no_findings, approved or failed', async () => {
    const r = rig()
    untouched(r.gh)
    raisePublisherEvent(store, draft(1, { kind: 'needs_you' }), T0)
    store.raiseNotification(noFindingsNotification(job(2), T0, false))
    raisePublisherEvent(store, draft(3, { kind: 'approved' }), T0)
    await r.pass()
    r.clock.set(T0 + 5 * 3_600_000)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['needs_you', 'no_findings', 'approved', 'reminder'])
  })

  const touches: [string, (gh: FakeGithub) => void][] = [
    [
      'the pending review was submitted',
      (gh) => gh.on('/repos/acme/api/pulls/1/reviews/555', json(200, { state: 'COMMENTED' })),
    ],
    [
      'the pending review was deleted',
      (gh) => gh.on('/repos/acme/api/pulls/1/reviews/555', json(404, { message: 'Not Found' })),
    ],
    [
      'the head moved',
      (gh) =>
        gh.on(
          '/repos/acme/api/pulls/1$',
          json(200, { state: 'open', merged: false, head: { sha: 'b'.repeat(40) } }),
        ),
    ],
    [
      'the pull request was closed',
      (gh) =>
        gh.on(
          '/repos/acme/api/pulls/1$',
          json(200, { state: 'closed', merged: false, head: { sha: HEAD } }),
        ),
    ],
    [
      'the pull request was merged',
      (gh) =>
        gh.on(
          '/repos/acme/api/pulls/1$',
          json(200, { state: 'closed', merged: true, head: { sha: HEAD } }),
        ),
    ],
  ]
  for (const [reason, change] of touches) {
    it(`no reminder once ${reason}, and it is not asked again`, async () => {
      const r = rig()
      untouched(r.gh)
      change(r.gh)
      raisePublisherEvent(store, draft(1), T0)
      await r.pass()
      r.clock.set(T0 + 5 * 3_600_000)
      await r.pass()
      assert.deepEqual(kinds(r.sent), ['draft_ready'])
      const asked = r.gh.calls.length
      r.clock.set(T0 + 9 * 3_600_000)
      await r.pass()
      assert.equal(r.gh.calls.length, asked, 'a touched item is not read again')
      assert.deepEqual(store.listWaiting(r.clock.now()), [])
    })
  }

  for (const [label, reply] of [
    ['a 5xx', () => json(503, { message: 'down' })],
    ['a block', () => json(403, { message: 'blocked' })],
    ['an odd body', () => json(200, 'not an object')],
  ] as const) {
    it(`${label} from GitHub leaves the item untouched and tries again after the retry wait`, async () => {
      const r = rig()
      untouched(r.gh)
      r.gh.on('/repos/acme/api/pulls/1$', reply)
      raisePublisherEvent(store, draft(1), T0)
      await r.pass()
      r.clock.set(T0 + 5 * 3_600_000)
      await r.pass()
      assert.deepEqual(kinds(r.sent), ['draft_ready'])
      assert.equal(r.gh.calls.length, 1)
      await r.pass()
      assert.equal(r.gh.calls.length, 1, 'not read again straight away')
      untouched(r.gh)
      r.clock.set(r.clock.now() + TOUCH_RETRY_MS)
      await r.pass()
      assert.deepEqual(kinds(r.sent), ['draft_ready', 'reminder'])
    })
  }

  it('a network failure reading GitHub is the same: untouched, retried later', async () => {
    const r = rig()
    r.gh.get = () => Promise.reject(new Error('offline'))
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    r.clock.set(T0 + 5 * 3_600_000)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['draft_ready'])
    assert.equal(store.listWaiting(r.clock.now()).length, 0, 'waiting for its retry time')
    assert.equal(store.listWaiting(r.clock.now() + TOUCH_RETRY_MS).length, 1)
  })

  it('an unreadable reminder check backs off to six hours once the item is over a day old', async () => {
    const r = rig()
    r.gh.get = () => Promise.reject(new Error('offline'))
    raisePublisherEvent(store, draft(1), T0)
    await r.pass()
    const late = T0 + SWEEP_EARLY_WINDOW_MS + 60_000
    r.clock.set(late)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['draft_ready'])
    const [row] = store.listInboxCandidates(10).filter((n) => n.kind === 'draft_ready')
    assert.equal(row?.touchRetryAt, late + SWEEP_LATE_MS)
  })

  it('reads at most a few pull requests per pass and goes on with the rest on the next', async () => {
    const r = rig()
    const total = MAX_TOUCH_READS + 2
    for (let n = 1; n <= total; n++) {
      untouched(r.gh, n)
      raisePublisherEvent(store, draft(n), T0)
    }
    await r.pass()
    r.clock.set(T0 + 5 * 3_600_000)
    await r.pass()
    assert.equal(
      r.gh.paths('/repos/acme/api/pulls/').filter((p) => !p.includes('/reviews/')).length,
      MAX_TOUCH_READS,
    )
    await r.pass()
    assert.equal(kinds(r.sent).filter((k) => k === 'reminder').length, total)
  })

  it('a reminder is not raised twice for one item', () => {
    raisePublisherEvent(store, draft(1), T0)
    const [row] = store.listUnsent(T0, 5)
    assert.ok(row)
    store.markSent(row.id, T0)
    const reminder = {
      ...publisherNotification(draft(1), T0),
      kind: 'reminder' as const,
      episode: `reminder:${row.id}`,
    }
    assert.equal(store.raiseReminder(row.id, reminder), true)
    assert.equal(store.raiseReminder(row.id, reminder), false)
    assert.equal(store.listUnsent(T0, 5).length, 1)
  })

  const raiseCondition = (): void => {
    store.patchState({
      breaker: { failures: 2, firstJobId: 1, mixed: true, trips: 1, until: T0 + 1, raised: true },
    })
    store.raiseNotification({
      ...publisherNotification(draft(1, { kind: 'needs_you' }), T0),
      jobId: null,
      repo: null,
      number: null,
      headSha: null,
      reviewId: null,
      condition: 'breaker',
      episode: 'breaker:1',
    })
  }

  it('a condition reminder needs no GitHub, and shows PRowlet rather than a pull request', async () => {
    const r = rig()
    raiseCondition()
    await r.pass()
    r.clock.set(T0 + 5 * 3_600_000)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['needs_you', 'reminder'])
    assert.deepEqual(r.gh.calls, [])
    assert.deepEqual(
      [r.sent[0]?.repo, r.sent[0]?.number, r.sent[0]?.url],
      ['prowlet', -1, undefined],
    )
  })

  it('a condition that cleared before the four hours is touched: no reminder', async () => {
    const r = rig()
    raiseCondition()
    await r.pass()
    store.patchState({
      breaker: {
        failures: 0,
        firstJobId: null,
        mixed: false,
        trips: 0,
        until: null,
        raised: false,
      },
    })
    r.clock.set(T0 + 5 * 3_600_000)
    await r.pass()
    assert.deepEqual(kinds(r.sent), ['needs_you'])
  })
})

describe('the touch sweep', () => {
  const pullPaths = (gh: FakeGithub): string[] =>
    gh.paths('/repos/acme/api/pulls/').filter((p) => !p.includes('/reviews/'))

  /** One sent draft whose reminder has gone out, standing at the clock's 5 hours. */
  async function reminded(r: ReturnType<typeof rig>, n = 1): Promise<void> {
    untouched(r.gh, n)
    raisePublisherEvent(store, draft(n), r.clock.now())
    await r.pass()
    r.clock.set(r.clock.now() + 5 * 3_600_000)
    await r.pass()
  }

  it('a reminded item later merged on GitHub is marked touched at the next due sweep and leaves the inbox', async () => {
    const r = rig()
    await reminded(r)
    assert.deepEqual(kinds(r.sent), ['draft_ready', 'reminder'])
    assert.equal(store.listInboxCandidates(10).filter((n) => n.kind === 'draft_ready').length, 1)
    r.gh.on(
      '/repos/acme/api/pulls/1$',
      json(200, { state: 'closed', merged: true, head: { sha: HEAD } }),
    )
    r.clock.set(r.clock.now() + SWEEP_EARLY_MS - 1)
    await r.pass()
    assert.equal(
      store.listInboxCandidates(10).filter((n) => n.kind === 'draft_ready').length,
      1,
      'not due yet',
    )
    r.clock.set(r.clock.now() + 1)
    await r.pass()
    assert.equal(store.listInboxCandidates(10).filter((n) => n.kind === 'draft_ready').length, 0)
    assert.deepEqual(store.listTouchSweep(r.clock.now() + 1e12, 10, 0), [])
  })

  it('an item with no channel to send to (handled) is swept too', async () => {
    const r = rig()
    untouched(r.gh)
    raisePublisherEvent(store, draft(1), T0)
    r.state.send = () =>
      Promise.resolve([{ channel: 'macos', status: 'unavailable', reason: 'not macOS' }])
    await r.pass()
    assert.equal(pullPaths(r.gh).length, 0, 'not looked at seconds after it was recorded')
    r.clock.set(T0 + SWEEP_EARLY_MS - 1)
    await r.pass()
    assert.equal(pullPaths(r.gh).length, 0, 'nor before an hour has passed')
    r.gh.on(
      '/repos/acme/api/pulls/1$',
      json(200, { state: 'closed', merged: false, head: { sha: HEAD } }),
    )
    r.clock.set(T0 + SWEEP_EARLY_MS)
    await r.pass()
    assert.deepEqual(store.listTouchSweep(r.clock.now() + 1e12, 10, 0), [])
    assert.equal(store.listInboxCandidates(10).length, 0)
  })

  it('a just-reminded item is not read again by the sweep in the same pass', async () => {
    const r = rig()
    await reminded(r)
    assert.equal(pullPaths(r.gh).length, 1, 'one read, for the reminder')
  })

  it('an untouched item is deferred by an hour in its first day, and by six hours after it', async () => {
    const r = rig()
    await reminded(r)
    const row = (): { touchRetryAt: number | null } => {
      const [found] = store.listInboxCandidates(10).filter((n) => n.kind === 'draft_ready')
      assert.ok(found)
      return found
    }
    // the reminder read at 5 h set the first wait
    assert.equal(row().touchRetryAt, T0 + 5 * 3_600_000 + SWEEP_EARLY_MS)
    r.clock.set(T0 + 6 * 3_600_000)
    await r.pass()
    assert.equal(row().touchRetryAt, T0 + 6 * 3_600_000 + SWEEP_EARLY_MS)
    const late = T0 + SWEEP_EARLY_WINDOW_MS + 60_000
    r.clock.set(late)
    await r.pass()
    assert.equal(row().touchRetryAt, late + SWEEP_LATE_MS)
    r.gh.clear()
    r.clock.set(late + SWEEP_LATE_MS - 1)
    await r.pass()
    assert.deepEqual(r.gh.calls, [], 'not read before it is due')
  })

  it('an unreadable item is looked at again after the usual retry in its first day, and after six hours later', async () => {
    const r = rig()
    await reminded(r)
    r.gh.get = () => Promise.reject(new Error('offline'))
    r.clock.set(T0 + 7 * 3_600_000)
    await r.pass()
    const row = () => store.listInboxCandidates(10).find((n) => n.kind === 'draft_ready')
    assert.equal(row()?.touchRetryAt, T0 + 7 * 3_600_000 + TOUCH_RETRY_MS)
    const late = T0 + SWEEP_EARLY_WINDOW_MS + 60_000
    r.clock.set(late)
    await r.pass()
    assert.equal(
      row()?.touchRetryAt,
      late + SWEEP_LATE_MS,
      'an item that can never be read backs off too',
    )
  })

  it('shares the read cap with the reminders, and the reminders go first', async () => {
    const r = rig()
    for (let n = 1; n <= 3; n++) await reminded(r, n)
    for (let n = 11; n < 11 + MAX_TOUCH_READS; n++) {
      untouched(r.gh, n)
      raisePublisherEvent(store, draft(n), r.clock.now())
    }
    await r.pass()
    r.clock.set(r.clock.now() + REMINDER_AFTER_MS)
    r.gh.clear()
    await r.pass()
    const reads = pullPaths(r.gh)
    assert.equal(reads.length, MAX_TOUCH_READS, 'one shared cap')
    assert.deepEqual(
      reads.map((p) => Number(p.split('/').pop())).sort((a, b) => a - b),
      [11, 12, 13, 14, 15],
      'every read went to a reminder',
    )
  })

  it('the sweep gets what the reminders leave of the cap', async () => {
    const r = rig()
    for (let n = 1; n <= 4; n++) await reminded(r, n)
    for (let n = 11; n <= 12; n++) {
      untouched(r.gh, n)
      raisePublisherEvent(store, draft(n), r.clock.now())
    }
    await r.pass()
    r.clock.set(r.clock.now() + REMINDER_AFTER_MS)
    r.gh.clear()
    await r.pass()
    assert.equal(pullPaths(r.gh).length, MAX_TOUCH_READS)
    assert.equal(kinds(r.sent).filter((k) => k === 'reminder').length, 4 + 2)
  })

  it('gives every row its turn when there are more than a pass can read', async () => {
    const r = rig()
    const total = MAX_TOUCH_READS + 3
    for (let n = 1; n <= total; n++) await reminded(r, n)
    r.clock.set(r.clock.now() + SWEEP_LATE_MS)
    r.gh.clear()
    await r.pass()
    await r.pass()
    const seen = new Set(pullPaths(r.gh))
    assert.equal(seen.size, total, 'the second pass reads the rows the first one left')
  })

  it('never reads a dry row or a condition notice', async () => {
    const r = rig()
    raisePublisherEvent(store, draft(1, { dry: true }), T0)
    store.patchState({
      breaker: { failures: 2, firstJobId: 1, mixed: true, trips: 1, until: T0 + 1, raised: true },
    })
    const id = store.raiseNotification({
      ...publisherNotification(draft(1, { kind: 'needs_you' }), T0),
      jobId: null,
      repo: null,
      number: null,
      headSha: null,
      reviewId: null,
      condition: 'breaker',
      episode: 'breaker:1',
    })
    assert.ok(id !== null)
    store.markHandled(id, T0)
    r.clock.set(T0 + 30 * 3_600_000)
    await r.pass()
    assert.deepEqual(r.gh.calls, [])
    assert.deepEqual(store.listTouchSweep(r.clock.now(), 10, 0), [])
  })

  it('a stop request during a sweep read ends the pass with the item undecided', async () => {
    const r = rig()
    await reminded(r)
    let asked: AbortSignal | undefined
    r.gh.get = (_path, options) => {
      asked = options?.signal
      return new Promise(() => undefined)
    }
    r.clock.set(T0 + 7 * 3_600_000)
    r.sender.kick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(asked)
    r.stop.abort()
    await r.sender.settled()
    const [found] = store.listInboxCandidates(10).filter((n) => n.kind === 'draft_ready')
    assert.equal(found?.touchRetryAt, T0 + 5 * 3_600_000 + SWEEP_EARLY_MS, 'nothing was decided')
    assert.equal(found?.lastTouchedAt, null)
  })

  it('a stop request before the sweep reads nothing', async () => {
    const r = rig()
    await reminded(r)
    r.gh.clear()
    r.clock.set(T0 + 7 * 3_600_000)
    r.stop.abort()
    await r.pass()
    assert.deepEqual(r.gh.calls, [])
  })
})

describe('raising a condition', () => {
  const failing = {
    store: {
      raiseNotification: (): never => {
        throw new Error('database is locked')
      },
      addEvent: (): void => undefined,
    },
    context: { ports: { clock: fixedClock(T0) } },
    config: { schedule: { timeZone: 'UTC' } },
  } as unknown as State

  it('a database error writing the row never reaches the failure path', () => {
    assert.doesNotThrow(() =>
      raiseCondition(failing, { kind: 'usage-limit-gave-up', scope: 'day', relimits: 5 }, false),
    )
    assert.doesNotThrow(() => raiseBreakerAlert(failing, false))
  })
})
