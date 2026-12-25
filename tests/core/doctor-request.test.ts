// The doctor check for requesting changes: the repository's own entry, whether its default branch limits who may
// dismiss reviews, the owner's switch, and a request that stands where requests are no longer asked for. Read-only:
// the only GitHub call is a GET, and the state database is asked for values only.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { requestChecks } from '../../src/core/doctor-request.js'
import type { CheckResult, StateView } from '../../src/core/doctor-types.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import { FakeGithub, json } from '../fake-github.js'
import { fakePorts } from '../fakes.js'
import { CONFIG, rig } from '../setup-rig.js'
import { classicBody, notAdmin, notProtected, ok } from '../fixtures/prState.js'

const MAY_NOT = 'your account may not be able to take back a request for changes here'
const PIN = '[github]\naccount = "octo-owner"\n'
const ASKING = `${PIN}[repos."acme/api"]\npublish = "post"\nrequest_changes = true\n`

function github(classic: ReturnType<typeof json>, branch = 'main'): FakeGithub {
  return new FakeGithub()
    .on('/repos/acme/api$', ok({ default_branch: branch }))
    .on(`/repos/acme/api/branches/${branch}/protection`, classic)
}

type Seen = { touched: string[] }
/** A state view that records every name asked of it, so a call that is not a read shows. */
function stateOf(
  over: { off?: boolean; standing?: { repo: string; number: number }[] } = {},
): StateView & Seen {
  const touched: string[] = []
  const base: StateView = {
    getState: () => ({ ...INITIAL_WATCH_STATE, requestChangesOff: over.off === true }),
    listJobs: () => [],
    listUsage: () => [],
    listOwnSkips: () => [],
    listStandingChangeRequests: () => over.standing ?? [],
  }
  return new Proxy(base as StateView & Seen, {
    get(target, name) {
      if (name === 'touched') return touched
      touched.push(String(name))
      return Reflect.get(target, name) as unknown
    },
  })
}

function run(
  config: string | null,
  gh: FakeGithub,
  state: StateView | null = stateOf(),
): Promise<CheckResult[]> {
  const base = fakePorts()
  return requestChecks(
    {
      ...base,
      app: {
        ...base.app,
        readConfig: () =>
          Promise.resolve(config === null ? { kind: 'missing' } : { kind: 'text', text: config }),
        github: () => gh,
        openStore: () => Promise.reject(new Error('the doctor opened the writable store')),
      },
    },
    state,
  )
}

const ids = (results: CheckResult[]): string[] => results.map((r) => r.id)

describe('doctor: requesting changes', () => {
  it('says nothing when no repository asks for requests and none stands', async () => {
    assert.deepEqual(
      await run(`${PIN}[repos."acme/api"]\napprove = true\n`, github(notProtected)),
      [],
    )
    assert.deepEqual(await run(null, github(notProtected)), [])
    assert.deepEqual(await run('not [valid', github(notProtected)), [])
  })

  it('is ok for an own entry with publish = "post" and a default branch that limits nobody', async () => {
    const gh = github(notProtected, 'trunk')
    const results = await run(ASKING, gh)
    assert.deepEqual(ids(results), ['request.entry.acme/api', 'request.dismissal.acme/api'])
    assert.deepEqual(
      results.map((r) => r.status),
      ['ok', 'ok'],
    )
    assert.equal(
      results[0]?.message,
      'acme/api: may request changes (request_changes = true in its own entry, with publish = "post").',
    )
    assert.equal(
      results[1]?.message,
      "acme/api: its default branch's classic protection does not limit who may dismiss reviews (rulesets and organisation settings are not checked).",
    )
    // read only: the default branch's own name, then its protection, and nothing else
    assert.deepEqual(gh.paths(), ['/repos/acme/api', '/repos/acme/api/branches/trunk/protection'])
  })

  it('is ok when classic protection has review rules but no limit on who dismisses', async () => {
    const results = await run(ASKING, github(ok(classicBody({ reviews: true }))))
    assert.equal(results[1]?.status, 'ok')
  })

  it('warns, saying the account may not be able to take a request back, when dismissals are limited', async () => {
    const body = classicBody({ reviews: true }) as Record<string, unknown>
    const reviews = body['required_pull_request_reviews'] as Record<string, unknown>
    reviews['dismissal_restrictions'] = { users: [{ login: 'someone-else' }], teams: [], apps: [] }
    const results = await run(ASKING, github(ok(body)))
    assert.equal(results[1]?.status, 'warn')
    assert.equal(
      results[1]?.message,
      `acme/api: its default branch limits who may dismiss reviews; ${MAY_NOT}.`,
    )
    assert.match(results[1]?.fix ?? '', /Restrict who can dismiss pull request reviews/)
  })

  it('warns when the protection cannot be read, because it might limit dismissals', async () => {
    for (const reply of [notAdmin, json(403, { message: 'Resource not accessible' })]) {
      const results = await run(ASKING, github(reply))
      assert.equal(results[1]?.status, 'warn')
      assert.ok(results[1]?.message.includes(MAY_NOT))
      assert.ok(results[1]?.message.includes('could not be read'))
    }
  })

  it('warns, not fails, when the default branch itself cannot be read', async () => {
    const gh = new FakeGithub().on('/repos/acme/api$', json(500, { message: 'down' }))
    const results = await run(ASKING, gh)
    assert.equal(results[1]?.status, 'warn')
    assert.ok(results[1]?.message.includes(MAY_NOT))
  })

  it('says when prowlet request-changes is off, and only then', async () => {
    const off = await run(ASKING, github(notProtected), stateOf({ off: true }))
    assert.equal(off[0]?.id, 'request.switch')
    assert.equal(off[0]?.status, 'ok')
    assert.match(off[0]?.message ?? '', /prowlet request-changes is off/)
    assert.match(off[0]?.fix ?? '', /prowlet request-changes on/)
    const on = await run(ASKING, github(notProtected), stateOf())
    assert.ok(!ids(on).includes('request.switch'))
    // with no state database the switch is not known, so nothing is said of it
    const none = await run(ASKING, github(notProtected), null)
    assert.ok(!ids(none).includes('request.switch'))
  })

  it('does not say the switch is off when no repository asks and none stands', async () => {
    assert.deepEqual(await run(PIN, github(notProtected), stateOf({ off: true })), [])
  })

  it('warns about a request that stands where request_changes is no longer true', async () => {
    const state = stateOf({
      standing: [
        { repo: 'acme/api', number: 4 },
        { repo: 'acme/web', number: 9 },
      ],
    })
    const results = await run(ASKING, github(notProtected), state)
    assert.deepEqual(ids(results), [
      'request.stale.acme/web#9',
      'request.entry.acme/api',
      'request.dismissal.acme/api',
    ])
    assert.equal(results[0]?.status, 'warn')
    // and with no repository asking at all, only that line is made, and GitHub is not read
    const gh = new FakeGithub()
    const alone = await run(PIN, gh, stateOf({ standing: [{ repo: 'acme/web', number: 9 }] }))
    assert.deepEqual(ids(alone), ['request.stale.acme/web#9'])
    assert.deepEqual(gh.calls, [])
  })

  it('writes nothing: it asks the state for values only and GitHub for one GET', async () => {
    const state = stateOf({ standing: [{ repo: 'acme/web', number: 9 }] })
    const gh = github(notProtected)
    await run(ASKING, gh, state)
    assert.deepEqual([...new Set(state.touched)].sort(), ['getState', 'listStandingChangeRequests'])
    assert.deepEqual(gh.paths(), ['/repos/acme/api', '/repos/acme/api/branches/main/protection'])
  })
})

describe('prowlet doctor with a repository that requests changes', () => {
  async function doctor(config: string, gh: FakeGithub) {
    const r = await rig()
    r.files.files.set(CONFIG, { text: config, mode: 0o600 })
    const ports = { ...r.ports, app: { ...r.ports.app, github: () => gh } }
    const out: string[] = []
    const code = await main(
      ['doctor', '--json'],
      { out: (t) => out.push(t), err: () => undefined },
      ports,
      { version: '0' },
    )
    const report = JSON.parse(out.join('')) as { checks: CheckResult[] }
    return { code, checks: report.checks }
  }

  it('lists the request results, and a warning among them does not change the exit code', async () => {
    const without = await doctor(`${PIN}[repos."acme/api"]\n`, new FakeGithub())
    assert.equal(
      without.checks.some((c) => c.id.startsWith('request.')),
      false,
    )
    const warned = await doctor(ASKING, github(notAdmin))
    assert.equal(warned.checks.find((c) => c.id === 'request.entry.acme/api')?.status, 'ok')
    const dismissal = warned.checks.find((c) => c.id === 'request.dismissal.acme/api')
    assert.equal(dismissal?.status, 'warn')
    assert.ok(dismissal?.message.includes(MAY_NOT))
    assert.equal(warned.code, without.code)
  })
})
