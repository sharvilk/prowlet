// `prowlet inbox` and `prowlet inbox --json` against a real in-memory state database: the screen, the
// document, that outside text is cleaned and that no token reaches either output.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { healthLine } from '../../src/core/command-inbox.js'
import { INBOX_CANDIDATE_LIMIT } from '../../src/core/views.js'
import type { HealthView } from '../../src/core/views.js'

import { main } from '../../src/core/cli.js'
import type { ConfigFile, Ports } from '../../src/core/ports.js'
import { reminderNotification } from '../../src/core/notifications.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const PINNED: ConfigFile = { kind: 'text', text: '[github]\naccount = "octo-owner"\n' }

function ports(config: ConfigFile = PINNED): { ports: Ports; tokenReads: number[] } {
  const tokenReads: number[] = []
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
    tokenReads,
    ports: {
      ...base,
      app: {
        ...base.app,
        readConfig: () => Promise.resolve(config),
        openStore: () => Promise.resolve({ ...store, close: () => undefined }),
        lock: {
          ...base.app.lock,
          inspect: () => Promise.resolve({ held: true as const, pid: 4123 }),
        },
        tokens: () => ({
          get: () => {
            tokenReads.push(1)
            return Promise.resolve(FAKE_TOKEN)
          },
          invalidate: () => undefined,
        }),
      },
    },
  }
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  return runWith(PINNED, ...argv)
}

async function runWith(
  config: ConfigFile,
  ...argv: string[]
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const rig = ports(config)
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, rig.ports, {
    version: '0',
  })
  return { code, out: out.join(''), err: err.join('') }
}

const row = (over: Partial<NewNotification> = {}): NewNotification => ({
  kind: 'draft_ready',
  jobId: null,
  repo: 'acme/api',
  number: 412,
  headSha: 'a'.repeat(40),
  title: 'Add retry to the uploader',
  summary: null,
  counts: { major: 1 },
  reviewId: '77',
  condition: null,
  episode: null,
  dry: false,
  createdAt: T0 - 2 * HOUR,
  ...over,
})
const sent = (over: Partial<NewNotification>, at = T0 - 2 * HOUR): number => {
  const id = store.raiseNotification(row(over))
  assert.notEqual(id, null)
  store.markSent(id as number, at)
  return id as number
}

describe('prowlet inbox', () => {
  it('says nothing needs you on an empty store', async () => {
    const { code, out } = await run('inbox')
    assert.equal(code, 0)
    assert.equal(
      out,
      [
        'prowlet inbox   nothing needs you',
        '',
        '  running · no check yet · 0 reviewing · 0 queued · 0 backlog · 0 failed',
        '',
      ].join('\n'),
    )
  })

  it('says a held draft is ready, or leads with its reason under reason_only, said once', async () => {
    const reason = 'The pull request comes from a fork, so it needs your own review.'
    sent({ kind: 'needs_you', number: 7, counts: null, title: 'Big one', summary: reason })
    const first = await run('inbox')
    assert.ok(first.out.includes('acme/api#7  draft ready, your own review needed  2 h ago'))
    const only = await runWith(
      {
        kind: 'text',
        text: '[github]\naccount = "octo-owner"\n[notify]\nheadline = "reason_only"\n',
      },
      'inbox',
    )
    assert.ok(only.out.includes(`acme/api#7  ${reason.replace(/\.$/, '')}  2 h ago`), only.out)
    assert.equal(only.out.split('comes from a fork').length, 2, only.out)
  })

  it('shows what needs you, then what finished, then the health line', async () => {
    sent({ title: 'Add retry to the uploader' }, T0 - 2 * HOUR - MIN)
    sent({
      kind: 'needs_you',
      number: 7,
      reviewId: null,
      counts: null,
      title: 'Big one',
      summary: 'The pull request comes from a fork, so it needs your own review.',
    })
    sent(
      {
        kind: 'approved',
        repo: 'acme/auth',
        number: 31,
        title: 'Bump the session library',
        counts: null,
      },
      T0 - 12 * MIN,
    )
    const { out } = await run('inbox')
    assert.equal(
      out,
      [
        'prowlet inbox   2 need you',
        '',
        '  needs you',
        '    acme/api#7  needs you  2 h ago  “Big one”',
        '      The pull request comes from a fork, so it needs your own review.',
        '      https://github.com/acme/api/pull/7',
        '    acme/api#412  draft ready  2 h ago  “Add retry to the uploader”',
        '      1 major',
        '      https://github.com/acme/api/pull/412',
        '',
        '  recent (last 24 h)',
        '    acme/auth#31  approved  12 min ago  “Bump the session library”',
        '',
        '  running · no check yet · 0 reviewing · 0 queued · 0 backlog · 0 failed',
        '',
      ].join('\n'),
    )
  })

  it('names a review that was cut off in the health line, as `status` does', () => {
    const health: HealthView = {
      service: { running: true, pid: 4 },
      zone: 'UTC',
      lastCheckAt: null,
      lastFailure: null,
      reviewingSince: null,
      paused: null,
      adminSwitchedOff: false,
      breaker: null,
      usageLimit: null,
      throttle: null,
      reserve: null,
      quietHours: null,
      dailyCap: null,
      interrupted: false,
      queue: { reviewing: 0, queued: 0, backlog: 0, failed: 0 },
      failedLastDay: 0,
      today: { reviews: 0, attempts: 0, outputTokens: null, costUsd: null, partial: false },
    }
    assert.doesNotMatch(healthLine(health, T0), /stopped while a review/)
    assert.match(
      healthLine({ ...health, interrupted: true }, T0),
      /the service stopped while a review was running$/,
    )
  })

  it('prints a versioned JSON document on one line', async () => {
    sent({ summary: null })
    const { code, out } = await run('inbox', '--json')
    assert.equal(code, 0)
    assert.equal(out.endsWith('\n'), true)
    assert.equal(out.trimEnd().includes('\n'), false)
    const doc = JSON.parse(out) as Record<string, unknown>
    assert.deepEqual(Object.keys(doc), [
      'version',
      'generatedAt',
      'counts',
      'truncated',
      'recentTruncated',
      'needsYou',
      'recent',
      'health',
      'home',
    ])
    assert.equal(doc['version'], 2)
    assert.equal(doc['generatedAt'], '2026-11-25T21:00:00.000Z')
    assert.deepEqual(doc['counts'], { needsYou: 1, superseded: 0, replaced: 0 })
    assert.equal(doc['truncated'], false)
    assert.equal(doc['recentTruncated'], false)
    const [item] = doc['needsYou'] as Record<string, unknown>[]
    assert.deepEqual(item, {
      id: item?.['id'],
      kind: 'draft_ready',
      repo: 'acme/api',
      number: 412,
      title: 'Add retry to the uploader',
      why: null,
      counts: { major: 1 },
      at: '2026-11-25T19:00:00.000Z',
      ageMs: 2 * HOUR,
      url: 'https://github.com/acme/api/pull/412',
      review: null,
    })
    assert.deepEqual(doc['recent'], [])
    const health = doc['health'] as Record<string, unknown>
    assert.deepEqual(health['service'], { running: true, pid: 4123 })
    assert.deepEqual(health['queue'], { reviewing: 0, queued: 0, backlog: 0, failed: 0 })
  })

  it('prints an empty document for an empty store', async () => {
    const doc = JSON.parse((await run('inbox', '--json')).out) as Record<string, unknown>
    assert.deepEqual(doc['counts'], { needsYou: 0, superseded: 0, replaced: 0 })
    assert.deepEqual(doc['needsYou'], [])
  })

  it('refuses other arguments with the usage line', async () => {
    for (const args of [['x'], ['--json', 'x'], ['--yaml']]) {
      const { code, out, err } = await run('inbox', ...args)
      assert.deepEqual([code, out], [2, ''])
      assert.equal(err, 'prowlet: usage: prowlet inbox [--json]\n')
    }
  })

  it('cleans outside text in both outputs', async () => {
    sent({ title: `Fix\u202e it\u0007\nnow ${FAKE_TOKEN} \u200b${'x'.repeat(400)}` })
    const human = (await run('inbox')).out
    const json = (await run('inbox', '--json')).out
    for (const text of [human, json]) {
      assert.ok(!text.includes(FAKE_TOKEN))
      assert.ok(!text.includes('\u202e') && !text.includes('\u200b') && !text.includes('\u0007'))
    }
    const title = (JSON.parse(json) as { needsYou: { title: string }[] }).needsYou[0]?.title ?? ''
    assert.ok(title.length <= 150)
    assert.match(human, /“Fix it now REDACTED-/)
  })

  it('drops invisible characters of every kind from a title', async () => {
    const tag = String.fromCodePoint(0xe0041, 0xe0042)
    sent({ title: `Fix\u061c the\u034f bug\u180e${tag} now` })
    const human = (await run('inbox')).out
    const json = (await run('inbox', '--json')).out
    for (const text of [human, json]) {
      for (const cp of [0x61c, 0x34f, 0x180e, 0xe0041, 0xe0042]) {
        assert.ok(!text.includes(String.fromCodePoint(cp)), cp.toString(16))
      }
    }
    assert.match(human, /“Fix the bug now”/)
  })

  it('cleans a stored repository that is not a plain owner/name, in both outputs', async () => {
    sent({ title: 'x', repo: 'acme/api\u202e\u0007\u061c\nnext' })
    const human = (await run('inbox')).out
    const json = (await run('inbox', '--json')).out
    for (const text of [human, json]) {
      assert.ok(!text.includes('\u202e') && !text.includes('\u0007') && !text.includes('\u061c'))
    }
    assert.match(human, /acme\/api next#412/)
    assert.equal(
      (JSON.parse(json) as { needsYou: { repo: string }[] }).needsYou[0]?.repo,
      'acme/api next',
    )
  })

  it('lists an old waiting item although more than 500 newer rows exist', async () => {
    sent({ title: 'The old one', number: 1 }, T0 - 5 * HOUR)
    for (let i = 0; i < 520; i += 1) {
      sent({ kind: 'approved', number: 1000 + i, title: `done ${i}`, counts: null }, T0 - MIN)
    }
    const doc = JSON.parse((await run('inbox', '--json')).out) as {
      needsYou: { title: string }[]
      recent: unknown[]
    }
    assert.deepEqual(
      doc.needsYou.map((i) => i.title),
      ['The old one'],
    )
    assert.equal(doc.recent.length, 10)
  })

  it('says on the screen when older waiting items are not shown', async () => {
    for (let i = 0; i <= INBOX_CANDIDATE_LIMIT; i += 1) {
      sent({ title: `waiting ${i}`, number: 3000 + i }, T0 - HOUR)
    }
    const human = (await run('inbox')).out
    assert.match(human, /older items are not shown: only the newest 1000 are looked at/)
    const doc = JSON.parse((await run('inbox', '--json')).out) as { truncated: boolean }
    assert.equal(doc.truncated, true)
  })

  it('keeps a reminded item listed', async () => {
    const id = sent({ title: 'Reminded one' }, T0 - 5 * HOUR)
    const first = store.listRecent(5).find((n) => n.id === id)
    assert.ok(first)
    assert.equal(store.raiseReminder(id, reminderNotification(first, T0 - HOUR)), true)
    const doc = JSON.parse((await run('inbox', '--json')).out) as { needsYou: { title: string }[] }
    assert.deepEqual(
      doc.needsYou.map((i) => i.title),
      ['Reminded one'],
    )
  })

  it('keeps a superseded item hidden although more than 500 newer rows exist', async () => {
    sent({ title: 'Old draft', number: 1, headSha: 'a'.repeat(40) }, T0 - 6 * HOUR)
    const id = store.raiseNotification(
      row({ kind: 'no_findings', number: 1, headSha: 'b'.repeat(40), counts: null }),
    )
    assert.notEqual(id, null)
    for (let i = 0; i < 520; i += 1) {
      sent({ kind: 'approved', number: 1000 + i, title: `done ${i}`, counts: null }, T0 - MIN)
    }
    const doc = JSON.parse((await run('inbox', '--json')).out) as {
      counts: unknown
      needsYou: unknown[]
    }
    assert.deepEqual(doc.counts, { needsYou: 0, superseded: 1, replaced: 1 })
    assert.deepEqual(doc.needsYou, [])
  })

  it('lists a finished posted review under recent', async () => {
    sent(
      { kind: 'posted', repo: 'acme/web', number: 9, title: 'Posted one', counts: null },
      T0 - MIN,
    )
    const { out } = await run('inbox')
    assert.match(out, /recent \(last 24 h\)\n {4}acme\/web#9 {2}review posted/)
  })

  it('never builds the link from stored text', async () => {
    sent({ title: 'x', repo: 'acme/api?next=https://evil.example' })
    const { out } = await run('inbox', '--json')
    assert.equal((JSON.parse(out) as { needsYou: { url: unknown }[] }).needsYou[0]?.url, null)
  })

  it('leaves a seeded token out of both outputs and never asks for one', async () => {
    sent({ title: `leak ${FAKE_TOKEN}`, summary: `Bearer ${FAKE_TOKEN}` })
    const out: string[] = []
    const rig = ports()
    for (const argv of [['inbox'], ['inbox', '--json']]) {
      await main(argv, { out: (t) => out.push(t), err: (t) => out.push(t) }, rig.ports, {
        version: '0',
      })
    }
    assert.ok(out.length >= 2)
    assert.ok(!out.join('').includes(FAKE_TOKEN))
    assert.deepEqual(rig.tokenReads, [])
  })
})
