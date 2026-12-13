// `prowlet dismiss` against a real in-memory state database: by pull request and by id, what it leaves
// alone, what it does to the inbox, the reminder and the sweep, the log line, and that GitHub and the token
// are never touched.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { INITIAL_BREAKER } from '../../src/core/breaker.js'
import { main } from '../../src/core/cli.js'
import { DISMISS_LOG_DETAIL } from '../../src/core/command-dismiss.js'
import type { Ports } from '../../src/core/ports.js'
import type { NewNotification } from '../../src/core/notifications.js'
import { remindersDue } from '../../src/core/reminder.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const HOUR = 60 * 60_000
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'

let store: WatchStore
let tokenReads: number[]
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  tokenReads = []
})
afterEach(() => store.close())

function ports(): Ports {
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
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
      tokens: () => ({
        get: () => {
          tokenReads.push(1)
          return Promise.resolve(FAKE_TOKEN)
        },
        invalidate: () => undefined,
      }),
    },
  }
}

async function run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports(), {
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
const sent = (over: Partial<NewNotification> = {}, at = T0 - 2 * HOUR): number => {
  const id = store.raiseNotification(row(over))
  assert.notEqual(id, null)
  store.markSent(id as number, at)
  return id as number
}
const needsYou = async (): Promise<number[]> => {
  const { out } = await run('inbox', '--json')
  const doc = JSON.parse(out) as { needsYou: { id: number }[] }
  return doc.needsYou.map((item) => item.id)
}

describe('prowlet dismiss', () => {
  it('dismisses a pull request by name and says so in one fixed line', async () => {
    const id = sent()
    const { code, out, err } = await run('dismiss', 'acme/api#412')
    assert.equal(code, 0)
    assert.equal(err, '')
    assert.equal(
      out,
      'dismissed acme/api#412 from your inbox on this Mac only; nothing changed on GitHub\n',
    )
    assert.equal(
      store.listInboxCandidates(10).some((n) => n.id === id),
      false,
    )
  })

  it('dismisses a pull request named by a link, with its tab and fragment', async () => {
    const id = sent()
    const { code, out, err } = await run(
      'dismiss',
      '<https://github.com/Acme/API/pull/412/files#discussion_r1>',
    )
    assert.equal(code, 0)
    assert.equal(err, '')
    assert.match(out, /^dismissed acme\/api#412 /)
    assert.equal(
      store.listInboxCandidates(10).some((n) => n.id === id),
      false,
    )
  })

  it('refuses an issue link and another host with their own sentences, and dismisses nothing', async () => {
    sent()
    const issue = await run('dismiss', 'https://github.com/acme/api/issues/412')
    assert.equal(issue.code, 2)
    assert.equal(issue.err, 'prowlet: that is a link to an issue, not a pull request\n')
    const host = await run('dismiss', 'https://git.example.com/acme/api/pull/412')
    assert.equal(host.code, 2)
    assert.equal(host.err, 'prowlet: PRowlet reviews pull requests on github.com only\n')
    assert.equal((await needsYou()).length, 1)
  })

  it('never repeats a refused argument back', async () => {
    sent()
    for (const arg of [
      'https://ghe.zebra-quartz.example/acme/api/pull/412',
      'https://github.com/acme/api/issues/412?zebra-quartz=1',
      'zebra-quartz/not a ref',
      'zebra-quartz',
    ]) {
      const { err, out } = await run('dismiss', arg)
      assert.ok(!err.includes('zebra-quartz') && !out.includes('zebra-quartz'), arg)
    }
  })

  it('reads a bare number as the inbox item id, never as a pull request number', async () => {
    const first = sent({ number: 2 })
    const second = sent({ number: 412 })
    const missing = await run('dismiss', '412')
    assert.equal(missing.code, 0)
    assert.equal(missing.out, 'nothing to dismiss for item 412: no item of it is waiting on you\n')
    assert.equal((await needsYou()).length, 2, 'pull request 412 was not dismissed')
    const done = await run('dismiss', String(first))
    assert.equal(done.code, 0)
    assert.deepEqual(await needsYou(), [second])
  })

  it('dismisses one item by the id the inbox prints', async () => {
    const keep = sent({ number: 7, title: 'Other' })
    const id = sent()
    const { code, out } = await run('dismiss', String(id))
    assert.equal(code, 0)
    assert.equal(
      out,
      'dismissed acme/api#412 from your inbox on this Mac only; nothing changed on GitHub\n',
    )
    assert.deepEqual(await needsYou(), [keep])
  })

  it('dismisses every waiting item of one pull request and leaves other pull requests', async () => {
    sent({ kind: 'needs_you', headSha: 'b'.repeat(40), reviewId: null }, T0 - 3 * HOUR)
    sent()
    const other = sent({ repo: 'acme/web', number: 9 })
    const { out } = await run('dismiss', 'ACME/api#412')
    assert.equal(
      out,
      'dismissed acme/api#412 from your inbox on this Mac only (2 waiting items, older ones included); nothing changed on GitHub\n',
    )
    assert.deepEqual(await needsYou(), [other])
  })

  it('says so, and exits 0, when nothing is waiting', async () => {
    const empty = await run('dismiss', 'acme/api#412')
    assert.equal(empty.code, 0)
    assert.equal(
      empty.out,
      'nothing to dismiss for acme/api#412: no item of it is waiting on you\n',
    )
    const byId = await run('dismiss', '99')
    assert.equal(byId.code, 0)
    assert.equal(byId.out, 'nothing to dismiss for item 99: no item of it is waiting on you\n')
    sent()
    await run('dismiss', 'acme/api#412')
    const again = await run('dismiss', 'acme/api#412')
    assert.match(again.out, /^nothing to dismiss/)
  })

  it('ignores a dry run row and a finished one', async () => {
    sent({ dry: true })
    sent({ kind: 'approved', counts: null })
    const { out } = await run('dismiss', 'acme/api#412')
    assert.match(out, /^nothing to dismiss/)
  })

  for (const argv of [
    [],
    ['nonsense'],
    ['acme/api'],
    ['acme/api#0'],
    ['0'],
    ['-3'],
    ['acme/api#1', 'extra'],
  ]) {
    it(`refuses the malformed arguments ${JSON.stringify(argv)} with a usage line`, async () => {
      sent()
      const { code, out, err } = await run('dismiss', ...argv)
      assert.equal(code, 2)
      assert.equal(out, '')
      assert.equal(err, 'prowlet: usage: prowlet dismiss <owner/repo#N | link | id>\n')
      assert.equal((await needsYou()).length, 1)
    })
  }

  it('refuses a notice about PRowlet itself, by id, and leaves it standing', async () => {
    store.patchState({ breaker: { ...INITIAL_BREAKER, raised: true } })
    const id = sent({
      kind: 'needs_you',
      repo: null,
      number: null,
      headSha: null,
      reviewId: null,
      condition: 'breaker',
      episode: 'breaker:1',
      title: 'Reviews are held',
    })
    const { code, out } = await run('dismiss', String(id))
    assert.equal(code, 0)
    assert.equal(
      out,
      `item ${id} is a notice about PRowlet itself and cannot be dismissed: it clears when the condition clears\n`,
    )
    assert.deepEqual(await needsYou(), [id])
    assert.equal(store.listEvents(10).length, 0)
  })

  it('refuses, by id, a notice about PRowlet itself that has no condition, only no pull request', async () => {
    const id = sent({
      kind: 'needs_you',
      repo: null,
      number: null,
      headSha: null,
      reviewId: null,
      condition: null,
      episode: 'account_mismatch:1',
      title: 'GitHub answered as another account',
    })
    const { code, out } = await run('dismiss', String(id))
    assert.equal(code, 0)
    assert.equal(
      out,
      `item ${id} is a notice about PRowlet itself and cannot be dismissed: it clears when the condition clears\n`,
    )
    assert.equal(store.listEvents(10).length, 0)
    assert.equal(
      store.listInboxCandidates(10).some((n) => n.id === id),
      true,
      'still a candidate: nothing was marked',
    )
  })

  it('finds nothing to dismiss for an id that is not a waiting item', async () => {
    const id = sent({ kind: 'approved', title: 'done', counts: null })
    const { code, out } = await run('dismiss', String(id))
    assert.equal(code, 0)
    assert.equal(out, `nothing to dismiss for item ${id}: no item of it is waiting on you\n`)
    assert.equal(store.listEvents(10).length, 0)
  })

  it('takes the item out of both inbox outputs', async () => {
    sent()
    assert.match((await run('inbox')).out, /acme\/api#412/)
    await run('dismiss', 'acme/api#412')
    const screen = await run('inbox')
    assert.match(screen.out, /nothing needs you/)
    assert.doesNotMatch(screen.out, /acme\/api#412/)
    assert.deepEqual(await needsYou(), [])
  })

  it('leaves no reminder and no sweep read behind', async () => {
    sent()
    sent({ number: 8, reviewId: null }, T0 - 5 * HOUR)
    // an item that is still unsent, so it would otherwise be sent after the dismissal
    store.raiseNotification(row({ number: 9 }))
    await run('dismiss', 'acme/api#412')
    await run('dismiss', 'acme/api#8')
    await run('dismiss', 'acme/api#9')
    const later = T0 + 24 * HOUR
    assert.deepEqual(store.listWaiting(later), [])
    assert.deepEqual(remindersDue(store.listWaiting(later), fixedClock(later)), [])
    assert.deepEqual(store.listTouchSweep(later, 50, 0), [])
    assert.deepEqual(store.listUnsent(later, 50), [])
  })

  it('raises a new item for a new head of the same pull request as usual', async () => {
    sent()
    await run('dismiss', 'acme/api#412')
    const fresh = store.raiseNotification(row({ headSha: 'c'.repeat(40), createdAt: T0 + 1 }))
    assert.notEqual(fresh, null)
    store.markSent(fresh as number, T0 + 1)
    assert.deepEqual(await needsYou(), [fresh])
  })

  it('writes one log line per dismissal and nothing when nothing matched', async () => {
    sent()
    sent({ headSha: 'b'.repeat(40) }, T0 - 3 * HOUR)
    await run('dismiss', 'acme/api#999')
    assert.equal(store.listEvents(10).length, 0)
    await run('dismiss', 'acme/api#412')
    const lines = store.listEvents(10).filter((e) => e.kind === 'dismissed')
    assert.equal(lines.length, 2)
    for (const line of lines) {
      assert.equal(line.repo, 'acme/api')
      assert.equal(line.number, 412)
      assert.equal(line.detail, DISMISS_LOG_DETAIL)
    }
    const log = await run('log')
    assert.equal(log.out.split('\n').filter((l) => l.endsWith(DISMISS_LOG_DETAIL)).length, 2)
  })

  it('never reads the token or reaches GitHub', async () => {
    sent()
    const requests: string[] = []
    const base = ports()
    const rig: Ports = {
      ...base,
      app: {
        ...base.app,
        github: () => {
          requests.push('github')
          throw new Error('dismiss must not build a GitHub client')
        },
        approvalWriter: () => {
          requests.push('writer')
          throw new Error('dismiss must not build a GitHub writer')
        },
      },
    }
    const out: string[] = []
    const code = await main(
      ['dismiss', 'acme/api#412'],
      { out: (t) => out.push(t), err: (t) => out.push(t) },
      rig,
      { version: '0' },
    )
    assert.equal(code, 0)
    assert.deepEqual(tokenReads, [])
    assert.deepEqual(requests, [])
    assert.ok(!out.join('').includes(FAKE_TOKEN))
  })
})
