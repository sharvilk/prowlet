// `prowlet menubar model --json` over a real in-memory state database (the one source of the menu: the same view
// `prowlet inbox --json` prints), and `prowlet menubar link <url>`, the one way the applet opens a pull request.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import type { MenuModel } from '../../src/core/menubar-model.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { ConfigFile, Ports } from '../../src/core/ports.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakeLinks, fakePorts, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const NO_REPOS = '[github]\naccount = "octo-owner"\n'
const PIN = `${NO_REPOS}[repos."acme/api"]\n`

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

function machine(config: string = PIN, running = true) {
  const links = fakeLinks()
  const base = fakePorts({ clock: fixedClock(T0) })
  const file: ConfigFile = { kind: 'text', text: config }
  const ports: Ports = {
    ...base,
    links,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve(file),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      lock: {
        ...base.app.lock,
        inspect: () =>
          Promise.resolve(running ? { held: true as const, pid: 4123 } : { held: false as const }),
      },
    },
  }
  async function prowlet(...argv: string[]) {
    const out: string[] = []
    const err: string[] = []
    const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
      version: '0',
    })
    return { code, out: out.join(''), err: err.join('') }
  }
  return { prowlet, links }
}

const row = (over: Partial<NewNotification> = {}): NewNotification => ({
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
  createdAt: T0 - 2 * HOUR,
  ...over,
})
const sent = (over: Partial<NewNotification>, at = T0 - 2 * HOUR): void => {
  const id = store.raiseNotification(row(over))
  assert.notEqual(id, null)
  store.markSent(id as number, at)
}

const asModel = (text: string): MenuModel => JSON.parse(text) as MenuModel

describe('prowlet menubar model --json', () => {
  it('prints one line of JSON: the inbox turned into the icon, the count and the rows', async () => {
    sent({})
    sent({ kind: 'approved', repo: 'acme/auth', number: 31, summary: null }, T0 - 12 * MIN)
    const { code, out, err } = await machine().prowlet('menubar', 'model', '--json')
    assert.equal(code, 0)
    assert.equal(err, '')
    assert.equal(out.split('\n').length, 2, 'one line')
    const model = asModel(out)
    assert.equal(model.icon, 'needs')
    assert.equal(model.countText, '')
    assert.equal(model.spoken, 'PRowlet, 1 pull request needs you')
    const titles = model.rows.map((r) => (r.kind === 'separator' ? '---' : r.title))
    assert.ok(titles.includes('Needs you (1)'))
    assert.ok(titles.includes('acme/api #412 · From a fork · 2 h'))
    assert.ok(titles.includes('Approved · acme/auth #31 · 12 min'))
  })

  it('reads the same view as `prowlet inbox --json`, so the two agree on what waits', async () => {
    sent({})
    sent({ number: 413 })
    const m = machine()
    const document = JSON.parse((await m.prowlet('inbox', '--json')).out) as {
      counts: { needsYou: number }
    }
    const model = asModel((await m.prowlet('menubar', 'model', '--json')).out)
    assert.equal(document.counts.needsYou, 2)
    const titles = model.rows.map((r) => (r.kind === 'separator' ? '---' : r.title))
    assert.ok(titles.includes(`Needs you (${document.counts.needsYou})`))
  })

  it('shows idle when nothing waits', async () => {
    assert.equal(asModel((await machine().prowlet('menubar', 'model', '--json')).out).icon, 'idle')
  })

  it('says the service is not running when no process holds the lock', async () => {
    const model = asModel((await machine(PIN, false).prowlet('menubar', 'model', '--json')).out)
    assert.equal(model.icon, 'problem')
    assert.equal(model.rows[0]?.kind === 'item' && model.rows[0].title, "PRowlet isn't running")
  })

  it('says the window is off when config.toml switches it off, and the menu still works', async () => {
    sent({})
    const model = asModel(
      (await machine(`${PIN}\n[window]\nenabled = false\n`).prowlet('menubar', 'model', '--json'))
        .out,
    )
    const first = model.rows[0]
    assert.ok(first?.kind === 'item' && first.title.startsWith('Window is off · '))
    assert.equal(first.action, undefined)
    const titles = model.rows.map((r) => (r.kind === 'separator' ? '---' : r.title))
    assert.ok(titles.includes('acme/api #412 · From a fork · 2 h'))
    assert.ok(!titles.includes('Open PRowlet'))
  })

  const UTC = `${PIN}\n[schedule]\ntime_zone = "UTC"\nmax_reviews_per_day = 25\n`
  const firstRow = async (config: string): Promise<string> => {
    const model = asModel((await machine(config).prowlet('menubar', 'model', '--json')).out)
    const first = model.rows[0]
    assert.ok(first?.kind === 'item')
    return first.title
  }

  it('says nothing has run yet on a fresh state', async () => {
    assert.equal(await firstRow(UTC), 'Running · no reviews yet')
  })

  it('counts against the daily cap the owner set', async () => {
    store.addReviews('2026-11-25', 7)
    assert.equal(await firstRow(UTC), 'Running · 7 of 25 reviews today')
    store.addReviews('2026-11-25', 18)
    assert.equal(await firstRow(UTC), 'Daily limit reached (25 of 25)')
  })

  it('names the pull request that is being reviewed', async () => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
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
        number: 412,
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
    assert.equal(store.claimNext(T0)?.number, 412)
    const model = asModel((await machine(UTC).prowlet('menubar', 'model', '--json')).out)
    assert.equal(model.icon, 'reviewing')
    assert.equal(model.rows[0]?.kind === 'item' && model.rows[0].title, 'Reviewing acme/api #412')
    assert.equal(model.spoken, 'PRowlet, reviewing a pull request')
  })

  it('says no repository is set up when the settings allow none', async () => {
    assert.equal(await firstRow(NO_REPOS), 'No repositories set up')
    assert.equal(await firstRow(`${NO_REPOS}[watch]\nallow = "all"\n`), 'Running · no reviews yet')
  })

  it('says what the last watch pass could not do with GitHub', async () => {
    store.patchState({ lastFailure: { kind: 'auth', message: 'bad token', at: T0 } })
    const down = asModel((await machine(UTC).prowlet('menubar', 'model', '--json')).out)
    assert.equal(down.icon, 'problem')
    assert.equal(down.rows[0]?.kind === 'item' && down.rows[0].title, 'GitHub sign-in expired')
    store.patchState({ lastFailure: { kind: 'network', message: 'offline', at: T0 } })
    const slow = asModel((await machine(UTC).prowlet('menubar', 'model', '--json')).out)
    assert.equal(slow.icon, 'idle')
    assert.equal(
      slow.rows[0]?.kind === 'item' && slow.rows[0].title,
      'GitHub unreachable · retrying',
    )
    store.patchState({ lastFailure: null })
    assert.equal(await firstRow(UTC), 'Running · no reviews yet')
  })

  it('stops with the usual line when the settings are unusable, and prints no model', async () => {
    const { code, out, err } = await machine('this is [not toml').prowlet(
      'menubar',
      'model',
      '--json',
    )
    assert.equal(code, 1)
    assert.equal(out, '')
    assert.ok(err.includes('config.toml'))
  })
})

describe('prowlet menubar link', () => {
  it("opens a pull request page through the owner's opener setting", async () => {
    const m = machine(`open_links_with = "chrome-incognito"\n${PIN}`)
    const { code, out, err } = await m.prowlet(
      'menubar',
      'link',
      'https://github.com/acme/api/pull/412',
    )
    assert.equal(code, 0)
    assert.equal(out + err, '')
    assert.deepEqual(m.links.opened, [
      { url: 'https://github.com/acme/api/pull/412', setting: { kind: 'chrome-incognito' } },
    ])
  })

  it('opens it the default way when the owner set nothing', async () => {
    const m = machine()
    await m.prowlet('menubar', 'link', 'https://github.com/acme/api/pull/9')
    assert.deepEqual(m.links.opened[0]?.setting, { kind: 'default' })
  })

  it('refuses every other address before anything is started, with one line and exit 1', async () => {
    for (const url of [
      'http://github.com/acme/api/pull/412',
      'https://evil.example/acme/api/pull/412',
      'https://github.com/acme/api/pull/412?x=1',
      'https://github.com/acme/api/issues/412',
      'https://github.com/acme/api',
      'file:///etc/passwd',
      '-a Calculator',
      '',
    ]) {
      const m = machine()
      const { code, out, err } = await m.prowlet('menubar', 'link', url)
      assert.equal(code, 1, url)
      assert.equal(out, '')
      assert.equal(
        err,
        'prowlet: only a pull request page on github.com can be opened; nothing was started\n',
      )
      assert.deepEqual(m.links.opened, [], url)
    }
  })

  it('says why when the opener could not start', async () => {
    const m = machine()
    m.links.outcome = { ok: false, sentence: 'the program that opens links could not be started' }
    const { code, err } = await m.prowlet('menubar', 'link', 'https://github.com/acme/api/pull/412')
    assert.equal(code, 1)
    assert.equal(err, 'prowlet: the program that opens links could not be started\n')
  })
})
