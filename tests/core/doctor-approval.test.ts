// The doctor check for approval: the stale-approval rule of each repository that has `approve = true`,
// through `approvalChecks` (and once through `prowlet doctor`) with a scripted GitHub.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { approvalChecks } from '../../src/core/doctor-approval.js'
import type { CheckResult } from '../../src/core/doctor-types.js'
import { json, FakeGithub } from '../fake-github.js'
import { fakePorts } from '../fakes.js'
import {
  classicBody,
  copilotOnlyRules,
  notAdmin,
  notProtected,
  observedRules,
  ok,
  rulesWith,
} from '../fixtures/prState.js'

const ACK = 'approval will need your acknowledgement for this repository'

function github(
  repo: string,
  rules: ReturnType<typeof ok>,
  classic: ReturnType<typeof ok>,
  branch = 'main',
): FakeGithub {
  return new FakeGithub()
    .on(`/repos/${repo}$`, ok({ default_branch: branch }))
    .on(`/repos/${repo}/rules/branches/${branch}`, rules)
    .on(`/repos/${repo}/branches/${branch}/protection`, classic)
}

function checks(config: string | null, gh: FakeGithub): Promise<CheckResult[]> {
  const base = fakePorts()
  return approvalChecks({
    ...base,
    app: {
      ...base.app,
      readConfig: () =>
        Promise.resolve(config === null ? { kind: 'missing' } : { kind: 'text', text: config }),
      github: () => gh,
    },
  })
}

const ONE = '[repos."acme/api"]\napprove = true\n'

describe('doctor: the stale-approval rule of approving repositories', () => {
  const dismiss = rulesWith(
    { dismiss_stale_reviews_on_push: true, require_last_push_approval: false },
    null,
  )

  it('on: ok, reading the default branch', async () => {
    const gh = github('acme/api', ok(dismiss), notProtected, 'trunk')
    const [r, ...rest] = await checks(ONE, gh)
    assert.equal(rest.length, 0)
    assert.deepEqual(r, {
      id: 'approval.stale.acme/api',
      status: 'ok',
      message: 'acme/api: its default branch dismisses approvals on new commits.',
      fix: null,
      details: [],
    })
    assert.deepEqual(gh.paths(), [
      '/repos/acme/api',
      '/repos/acme/api/rules/branches/trunk',
      '/repos/acme/api/branches/trunk/protection',
    ])
  })

  it('on through classic protection alone', async () => {
    const gh = github('acme/api', ok([]), ok(classicBody({ lastPush: true })))
    assert.equal((await checks(ONE, gh))[0]?.status, 'ok')
  })

  it('off: warns with the acknowledgement sentence', async () => {
    const [r] = await checks(ONE, github('acme/api', ok(observedRules), notProtected))
    assert.equal(r?.status, 'warn')
    assert.equal(
      r?.message,
      `acme/api: its default branch does not dismiss approvals on new commits; ${ACK}.`,
    )
  })

  it('unreadable: classic protection cannot be read by a non-admin', async () => {
    const [r] = await checks(ONE, github('acme/api', ok(copilotOnlyRules), notAdmin))
    assert.equal(r?.status, 'warn')
    assert.equal(
      r?.message,
      `acme/api: whether its default branch dismisses approvals on new commits could not be read; ${ACK}.`,
    )
  })

  it('unreadable when the repository itself cannot be read', async () => {
    const gh = new FakeGithub().on('/repos/acme/api$', json(500, {}))
    assert.equal((await checks(ONE, gh))[0]?.message.includes('could not be read'), true)
  })

  it('checks each repository with approve = true, and none without it', async () => {
    const config = `${ONE}[repos."acme/web"]\n[repos."acme/docs"]\napprove = false\n`
    const gh = github('acme/api', ok(dismiss), notProtected)
    const out = await checks(config, gh)
    assert.deepEqual(
      out.map((r) => r.id),
      ['approval.stale.acme/api'],
    )
    assert.ok(!gh.paths().some((p) => p.includes('acme/web') || p.includes('acme/docs')))
  })

  it('says a wildcard cannot be listed, without reading anything', async () => {
    const gh = new FakeGithub()
    const [r] = await checks('[repos."acme/*"]\napprove = true\n', gh)
    assert.equal(r?.status, 'warn')
    assert.ok(r?.message.endsWith(`${ACK}.`))
    assert.equal(gh.calls.length, 0)
  })

  it('adds nothing without a readable config or an approving repository', async () => {
    const gh = new FakeGithub()
    assert.deepEqual(await checks(null, gh), [])
    assert.deepEqual(await checks('[repos."acme/api"]\n', gh), [])
    assert.deepEqual(await checks('this is [not toml', gh), [])
    assert.equal(gh.calls.length, 0)
  })

  it('never puts text from GitHub in a result', async () => {
    const gh = github(
      'acme/api',
      ok([{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: false } }]),
      json(403, { message: 'SECRET-FROM-GITHUB' }),
      'SECRET-BRANCH',
    )
    const text = JSON.stringify(await checks(ONE, gh))
    assert.ok(!text.includes('SECRET'))
  })
})
