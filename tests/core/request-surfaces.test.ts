// A request for changes is told from a Comment on every surface that names an outcome: the words of the notice and
// the webhook, the menu bar, the terminal screen, `prowlet inbox`, the pull request's story, the ledger words, and the
// chat's facts. Each pair has both directions: a request is a request, and a Comment, an approval, or a "not
// requested" notice is none.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { buildMenuModel } from '../../src/core/menubar-model.js'
import type { MenuRow } from '../../src/core/menubar-model.js'
import { REQUEST_PREFIX } from '../../src/core/notifications.js'
import type { NewNotification } from '../../src/core/notifications.js'
import { headline, isRequestSummary, notificationText } from '../../src/core/notifyEvent.js'
import type { NotifyEvent } from '../../src/core/notifyEvent.js'
import { requestNowOf, SETTLED_WORDS } from '../../src/core/requestNow.js'
import { webhookPayload } from '../../src/core/webhookPayload.js'
import { CHANGE_REQUEST_SETTLED } from '../../src/core/watch-ports.js'
import type { StoredChangeRequest, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'
import { health, inbox, item } from '../menubarFixtures.js'

const REQUEST = `${REQUEST_PREFIX}1 blocker, 2 major.`
const COMMENT = 'Not approved because: a check is failing.'
const NOT_MADE = 'Not requested because: requests for changes are turned off.'

const event: NotifyEvent = {
  kind: 'posted',
  repo: 'acme/api',
  number: 412,
  title: 'Add rate limiting',
  url: 'https://github.com/acme/api/pull/412',
  counts: { blocker: 1, major: 2 },
  summary: REQUEST,
}

describe('what a posted review is called', () => {
  it('tells a request from every other posted review by its words, and only a posted one', () => {
    assert.equal(isRequestSummary(REQUEST), true)
    for (const other of [COMMENT, NOT_MADE, '', null, undefined, 'requested changes: lower case']) {
      assert.equal(isRequestSummary(other), false, String(other))
    }
    assert.equal(headline('posted', REQUEST), 'Requested changes')
    assert.equal(headline('posted', COMMENT), 'Review posted')
    assert.equal(headline('posted'), 'Review posted')
    // the words make a request only of a posted review
    assert.equal(headline('approved', REQUEST), 'Approved')
    assert.equal(headline('needs_you', REQUEST), 'Needs you')
  })

  it('heads the desktop notice and the webhook with the request, and a Comment with the old words', () => {
    assert.equal(notificationText(event).title, 'PRowlet: Requested changes')
    assert.equal(notificationText({ ...event, summary: COMMENT }).title, 'PRowlet: Review posted')
    assert.match(webhookPayload(event).text, /^PRowlet: Requested changes: acme\/api#412/)
    assert.match(webhookPayload({ ...event, summary: COMMENT }).text, /^PRowlet: Review posted:/)
    // the webhook's own fields are the same as for a Comment
    assert.equal(webhookPayload(event).event.kind, 'posted')
    assert.deepEqual(Object.keys(webhookPayload(event).event), [
      'kind',
      'repo',
      'number',
      'title',
      'url',
      'summary',
      'counts',
    ])
  })
})

describe('the menu bar', () => {
  const rows = (kind: 'posted' | 'approved', why: string | null): MenuRow[] =>
    buildMenuModel({
      inbox: inbox({ recent: [item({ number: 5, kind, why, counts: { major: 1 } })] }),
      windowEnabled: true,
      dailyCap: 10,
      drawCount: true,
    }).rows

  const recentTitle = (list: MenuRow[]): string =>
    list.flatMap((r) => (r.kind === 'item' && / #5 · /.test(r.title) ? [r.title] : []))[0] ?? ''

  it('says Requested changes for a request, Commented for a Comment', () => {
    assert.match(recentTitle(rows('posted', REQUEST)), /^Requested changes · acme\/api #5 · /)
    assert.match(recentTitle(rows('posted', COMMENT)), /^Commented · acme\/api #5 · /)
    assert.match(recentTitle(rows('posted', NOT_MADE)), /^Commented · /)
    assert.match(recentTitle(rows('approved', REQUEST)), /^Approved · /)
  })

  it('does not raise the needs-you tile, the count or the spoken name for a request', () => {
    const base = buildMenuModel({
      inbox: inbox({ recent: [] }),
      windowEnabled: true,
      dailyCap: 10,
      drawCount: true,
    })
    const withRequest = buildMenuModel({
      inbox: inbox({ recent: [item({ number: 5, kind: 'posted', why: REQUEST })] }),
      windowEnabled: true,
      dailyCap: 10,
      drawCount: true,
    })
    assert.equal(withRequest.icon, base.icon)
    assert.equal(withRequest.countText, base.countText)
    assert.equal(withRequest.attention, base.attention)
    assert.equal(withRequest.spoken, base.spoken)
    assert.equal(base.attention, 'none')
    assert.equal(health().paused, null)
  })
})

describe('prowlet inbox', () => {
  let store: WatchStore
  beforeEach(async () => {
    store = await openWatchStore(':memory:')
  })
  afterEach(() => store.close())

  const T0 = Date.parse('2026-12-17T20:00:00Z')
  const sentRow = (number: number, summary: string): void => {
    const row: NewNotification = {
      kind: 'posted',
      jobId: null,
      repo: 'acme/api',
      number,
      headSha: 'a'.repeat(40),
      title: `Pull ${number}`,
      summary,
      counts: { blocker: 1 },
      reviewId: '77',
      condition: null,
      episode: null,
      dry: false,
      createdAt: T0 - 60_000,
    }
    const id = store.raiseNotification(row)
    assert.notEqual(id, null)
    store.markSent(id as number, T0 - 60_000)
  }

  async function inboxOut(...args: string[]): Promise<string> {
    const out: string[] = []
    const base = fakePorts({ clock: fixedClock(T0) })
    const ports = {
      ...base,
      app: {
        ...base.app,
        readConfig: () =>
          Promise.resolve({ kind: 'text' as const, text: '[github]\naccount = "octo-owner"\n' }),
        openStore: () => Promise.resolve({ ...store, close: () => undefined }),
        lock: {
          ...base.app.lock,
          inspect: () => Promise.resolve({ held: true as const, pid: 4123 }),
        },
      },
    }
    await main(['inbox', ...args], { out: (t) => out.push(t), err: () => undefined }, ports, {
      version: '0',
    })
    return out.join('')
  }

  it('names a request as one and a Comment as a posted review', async () => {
    sentRow(1, REQUEST)
    sentRow(2, COMMENT)
    const text = await inboxOut()
    assert.match(text, /acme\/api#1 {2}requested changes {2}60 s ago/)
    assert.match(text, /acme\/api#2 {2}review posted {2}60 s ago/)
  })

  it('keeps the document at version 1, the kind posted, and the sentence in why, for a request', async () => {
    sentRow(1, REQUEST)
    const doc = JSON.parse(await inboxOut('--json')) as {
      version: number
      recent: { kind: string; why: string }[]
      home: { outcomes24h: { commented: number; requested: number } }
    }
    assert.equal(doc.version, 1)
    assert.deepEqual(
      doc.recent.map((r) => [r.kind, r.why]),
      [['posted', REQUEST]],
    )
    assert.equal(doc.home.outcomes24h.requested, 1)
    assert.equal(doc.home.outcomes24h.commented, 0)
  })
})

describe('where a request stands, in words', () => {
  const row = (over: Partial<StoredChangeRequest>): StoredChangeRequest => ({
    jobId: 1,
    repo: 'acme/api',
    number: 7,
    headSha: 'a1'.repeat(20),
    repositoryId: '5001',
    state: 'standing',
    reviewId: 9,
    loggedAt: 100,
    standingAt: 200,
    settledAt: null,
    settledWhy: null,
    refusedAt: null,
    nextCheckAt: 0,
    findingKeys: [],
    fixedKeys: [],
    ...over,
  })

  it('says a standing request stands, with the commit, and nothing when there is no row', () => {
    assert.equal(requestNowOf(null), null)
    const stands = requestNowOf(row({}))
    assert.equal(stands?.stands, true)
    assert.equal(stands?.label, 'Request stands')
    assert.match(stands?.detail ?? '', /commit a1a1a1a is still on the pull request/)
    assert.equal(stands?.at, 200)
  })

  it('says a request taken back is taken back, with why, for every reason the ledger knows', () => {
    for (const why of CHANGE_REQUEST_SETTLED) {
      const now = requestNowOf(
        row({
          state: why === 'not_found' ? 'lost' : 'cleared',
          settledAt: 300,
          settledWhy: why,
        }),
      )
      assert.equal(now?.stands, false, why)
      if (why === 'not_found') assert.equal(now?.label, 'Request not found')
      else {
        assert.equal(now?.label, 'Request taken back', why)
        assert.ok((now?.detail ?? '').includes(SETTLED_WORDS[why]), why)
      }
      assert.equal(now?.at, 300)
    }
  })

  it('says only that a request is taken back when the stored reason is one it does not know', () => {
    const now = requestNowOf(
      row({ state: 'cleared', settledAt: 300, settledWhy: 'from_a_later_version' as never }),
    )
    assert.equal(now?.label, 'Request taken back')
    assert.equal(now?.detail, "PRowlet's request for changes on commit a1a1a1a is taken back.")
  })

  it('does not say a request stands while it is only being written', () => {
    const writing = requestNowOf(row({ state: 'writing', reviewId: null, standingAt: null }))
    assert.equal(writing?.stands, false)
    assert.equal(writing?.label, 'Request not confirmed')
  })
})
