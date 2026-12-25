// The doctor's line about the owner's own pull requests: said only while they are not reviewed and one was seen
// lately in a listed repository. It reads the state database alone and is never a warning.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { watchOnce } from '../../src/core/watcher.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import { FakeGithub, json } from '../fake-github.js'
import { liveRun } from '../liveRun.js'
import {
  OWNER,
  TEAM_CORE,
  pullJson,
  searchJson,
  teamsJson,
  threadJson,
  viewerJson,
} from '../fixtures/github.js'
import { CONFIG, HOME, rig } from '../setup-rig.js'

const STATE = `${HOME}/.prowlet/state.db`
const DAY = 86_400_000
const LINE =
  'Your own pull requests are not reviewed, and PRowlet saw some in a listed repository in the last 14 days. To have them reviewed for your eyes only, set `own_pull_requests = "private"` under [watch].'

const configText = (watch = '', repo = ''): string =>
  `[watch]\nallow = "list"\n${watch}\n[github]\naccount = "${OWNER}"\n[repos."acme/api"]\n${repo}\n`

type Rig = Awaited<ReturnType<typeof rig>>

/** A rig whose watcher has had one notification thread about a pull request of `author`'s, with the key off. */
async function seen(author: string, text = configText()): Promise<Rig> {
  const r = await rig({ files: { [CONFIG]: text }, passOnSleep: 1 })
  const gh = new FakeGithub()
  let etag = 'W/"v1"'
  gh.on('/user', json(200, viewerJson()))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/notifications?all=true&per_page=1', () =>
    json(200, [], { etag, 'x-poll-interval': '60' }),
  )
  gh.on('/notifications?all=true&since=', () =>
    json(200, [
      threadJson({
        number: 3,
        reason: 'comment',
        updatedAt: new Date(r.clock.now()).toISOString(),
      }),
    ]),
  )
  gh.on('/search/issues', json(200, searchJson([])))
  gh.on('/repos/acme/api/pulls/3$', json(200, pullJson({ number: 3, author, users: [] })))
  const off = parseWatchConfig({ repos: { 'acme/api': {} } })
  assert.ok(off.ok)
  const pass = () =>
    watchOnce({
      http: gh,
      store: r.store,
      clock: r.clock,
      config: off.config,
      retries: DEFAULT_RETRIES,
      limits: NO_LIMITS,
      account: OWNER,
      forgetToken: () => {},
    })
  await pass()
  etag = 'W/"v2"'
  r.clock.set(r.clock.now() + 10 * 60_000)
  await pass()
  // doctor opens the state database only when its file is there
  r.files.files.set(STATE, { text: '', mode: 0o600 })
  return r
}

type Check = { id: string; status: string; message: string; fix: string | null }
async function doctor(r: Rig): Promise<{ code: number; own: Check[]; warnings: number }> {
  const { code, out } = await r.prowlet('doctor', '--json')
  const { checks } = JSON.parse(out) as { checks: Check[] }
  return {
    code,
    own: checks.filter((c) => c.id === 'watch.own'),
    warnings: checks.filter((c) => c.status === 'warn').length,
  }
}

describe('doctor: your own pull requests', () => {
  it('says one line when the key is off and one of yours was seen lately; no warning, same exit code', async () => {
    const mine = await seen(OWNER)
    const theirs = await seen('someone-else')
    const a = await doctor(mine)
    const b = await doctor(theirs)
    assert.deepEqual(a.own, [{ ...a.own[0], status: 'ok', message: LINE, fix: null }])
    assert.deepEqual(b.own, [])
    assert.equal(a.code, b.code)
    assert.equal(a.warnings, b.warnings)
    const plain = await mine.prowlet('doctor', '--plain')
    assert.equal(plain.out.split(LINE).length, 2)
  })

  it('says it at a terminal too, where only what needs the owner is printed', async () => {
    const r = await seen(OWNER)
    const { screen } = await liveRun(r.ports, ['doctor'])
    assert.ok(
      screen.replace(/\s+/g, ' ').includes('Your own pull requests are not reviewed'),
      screen,
    )
  })

  it('says nothing with the key on anywhere', async () => {
    for (const text of [
      configText('own_pull_requests = "private"'),
      configText('', 'own_pull_requests = "post"'),
    ]) {
      const r = await seen(OWNER)
      r.files.files.set(CONFIG, { text, mode: 0o600 })
      assert.deepEqual((await doctor(r)).own, [])
    }
  })

  it('says nothing after 14 days, or once the repository is no longer listed', async () => {
    const old = await seen(OWNER)
    old.clock.set(old.clock.now() + 15 * DAY)
    assert.deepEqual((await doctor(old)).own, [])
    const gone = await seen(OWNER)
    gone.files.files.set(CONFIG, {
      text: configText().replace('acme/api', 'acme/web'),
      mode: 0o600,
    })
    assert.deepEqual((await doctor(gone)).own, [])
  })

  it('asks GitHub nothing', async () => {
    const r = await seen(OWNER)
    // the rig has no GitHub of its own, so a read would fail the command
    const { own } = await doctor(r)
    assert.equal(own.length, 1)
  })
})
