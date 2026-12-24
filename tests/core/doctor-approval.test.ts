// The doctor check for approval: the stale-approval rule of each repository that has `approve = true`,
// through `approvalChecks` (and once through `prowlet doctor`) with a scripted GitHub.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { approvalChecks } from '../../src/core/doctor-approval.js'
import type { CheckResult } from '../../src/core/doctor-types.js'
import { json, FakeGithub } from '../fake-github.js'
import { fakePorts } from '../fakes.js'
import { CONFIG, rig } from '../setup-rig.js'
import {
  branchBody,
  classicBody,
  copilotOnlyRules,
  notAdmin,
  notProtected,
  observedRules,
  ok,
  rulesWith,
  rulesetOnlyBranch,
  GUARD,
  workflowsRule,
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
    .on(`/repos/${repo}/branches/${branch}$`, ok(branchBody('off', [])))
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

const PIN = '[github]\naccount = "octo-owner"\n'
const ONE = `${PIN}[repos."acme/api"]\napprove = true\n`

describe('doctor: the stale-approval rule of approving repositories', () => {
  const dismiss = rulesWith(
    { dismiss_stale_reviews_on_push: true, require_last_push_approval: false },
    null,
  )

  it('on: ok, reading the default branch', async () => {
    const gh = github('acme/api', ok(dismiss), notProtected, 'trunk')
    const [r, ...rest] = await checks(ONE, gh)
    assert.deepEqual(
      rest.map((c) => c.id),
      ['approval.hold.acme/api'],
    )
    assert.deepEqual(r, {
      id: 'approval.stale.acme/api',
      status: 'ok',
      message: 'acme/api: its default branch dismisses approvals on new commits.',
      fix: null,
      details: [],
    })
    assert.deepEqual(gh.paths(), [
      '/repos/acme/api',
      '/repos/acme/api/rules/branches/trunk?per_page=100&page=1',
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

  it('off with accept_stale_approval = true: ok, saying the acknowledgement allows it', async () => {
    const config = `${ONE}accept_stale_approval = true\n`
    const [r] = await checks(config, github('acme/api', ok(observedRules), notProtected))
    assert.deepEqual(r, {
      id: 'approval.stale.acme/api',
      status: 'ok',
      message:
        'acme/api: its default branch does not dismiss approvals on new commits; accept_stale_approval = true accepts that, so approval is allowed there.',
      fix: null,
      details: [],
    })
  })

  it('unreadable with accept_stale_approval = true: ok too, and without it the fix says how to accept', async () => {
    const config = `${ONE}accept_stale_approval = true\n`
    const [accepted] = await checks(config, github('acme/api', ok(copilotOnlyRules), notAdmin))
    assert.equal(accepted?.status, 'ok')
    assert.ok(accepted?.message.includes('accept_stale_approval = true accepts that'))
    const [open] = await checks(ONE, github('acme/api', ok(copilotOnlyRules), notAdmin))
    assert.equal(open?.status, 'warn')
    assert.ok(open?.fix?.includes('accept_stale_approval = true'), open?.fix ?? '')
    const [off] = await checks(ONE, github('acme/api', ok(observedRules), notProtected))
    assert.ok(off?.fix?.includes('accept_stale_approval = true'), off?.fix ?? '')
  })

  it('on needs no acknowledgement and says nothing about one', async () => {
    const config = `${ONE}accept_stale_approval = true\n`
    const [r] = await checks(config, github('acme/api', ok(dismiss), notProtected))
    assert.equal(r?.message, 'acme/api: its default branch dismisses approvals on new commits.')
  })

  it('unreadable: classic protection cannot be read by a non-admin', async () => {
    const [r] = await checks(ONE, github('acme/api', ok(copilotOnlyRules), notAdmin))
    assert.equal(r?.status, 'warn')
    assert.equal(
      r?.message,
      `acme/api: whether its default branch dismisses approvals on new commits could not be read; ${ACK}.`,
    )
  })

  it('off for a ruleset-only branch when classic cannot be read but is not enabled', async () => {
    const gh = github('acme/api', ok(observedRules), notAdmin)
    gh.on('/repos/acme/api/branches/main$', ok(rulesetOnlyBranch))
    assert.equal((await checks(ONE, gh))[0]?.status, 'warn')
    assert.ok((await checks(ONE, gh))[0]?.message.includes('does not dismiss'))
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
      ['approval.stale.acme/api', 'approval.hold.acme/api'],
    )
    assert.ok(!gh.paths().some((p) => p.includes('acme/web') || p.includes('acme/docs')))
  })

  it('says whether hold_for_others is on (the default) or off, per repository', async () => {
    const config = `${ONE}[repos."acme/web"]\napprove = true\nhold_for_others = false\n`
    const gh = github('acme/api', ok(dismiss), notProtected).on(
      '/repos/acme/web$',
      ok({ default_branch: 'main' }),
    )
    const out = await checks(config, gh)
    const hold = (repo: string): CheckResult | undefined =>
      out.find((c) => c.id === `approval.hold.${repo}`)
    assert.equal(hold('acme/api')?.status, 'ok')
    assert.ok(
      hold('acme/api')?.message.includes('hold_for_others is on'),
      hold('acme/api')?.message,
    )
    assert.ok(
      hold('acme/web')?.message.includes('hold_for_others is off'),
      hold('acme/web')?.message,
    )
  })

  it('shows lowered_holds_approval only for a repository that turns it off', async () => {
    const config = `${ONE}[repos."acme/web"]\napprove = true\nlowered_holds_approval = false\n`
    const gh = github('acme/api', ok(dismiss), notProtected).on(
      '/repos/acme/web$',
      ok({ default_branch: 'main' }),
    )
    const out = await checks(config, gh)
    const lowered = (repo: string): CheckResult | undefined =>
      out.find((c) => c.id === `approval.lowered.${repo}`)
    assert.equal(lowered('acme/api'), undefined)
    assert.ok(lowered('acme/web')?.message.includes('lowered_holds_approval is off'))
  })

  it('shows note_aside_holds_approval only for a repository that turns it off', async () => {
    const config = `${ONE}[repos."acme/web"]\napprove = true\nnote_aside_holds_approval = false\n`
    const gh = github('acme/api', ok(dismiss), notProtected).on(
      '/repos/acme/web$',
      ok({ default_branch: 'main' }),
    )
    const out = await checks(config, gh)
    const noteAside = (repo: string): CheckResult | undefined =>
      out.find((c) => c.id === `approval.note_aside.${repo}`)
    assert.equal(noteAside('acme/api'), undefined)
    assert.ok(noteAside('acme/web')?.message.includes('note_aside_holds_approval is off'))
  })

  it('shows refuted_holds_approval only for a repository that sets it to all', async () => {
    const config = `${ONE}[repos."acme/web"]\napprove = true\nrefuted_holds_approval = "all"\n`
    const gh = github('acme/api', ok(dismiss), notProtected).on(
      '/repos/acme/web$',
      ok({ default_branch: 'main' }),
    )
    const out = await checks(config, gh)
    const refuted = (repo: string): CheckResult | undefined =>
      out.find((c) => c.id === `approval.refuted.${repo}`)
    assert.equal(refuted('acme/api'), undefined)
    assert.ok(refuted('acme/web')?.message.includes('refuted_holds_approval is all'))
  })

  it('shows approval_mode only for a repository that sets it to something but balanced', async () => {
    const config = `${ONE}[repos."acme/web"]\napprove = true\napproval_mode = "lenient"\n[repos."acme/docs"]\napprove = true\napproval_mode = "balanced"\n[repos."acme/ops"]\napprove = true\napproval_mode = "strict"\n`
    const gh = github('acme/api', ok(dismiss), notProtected)
      .on('/repos/acme/web$', ok({ default_branch: 'main' }))
      .on('/repos/acme/docs$', ok({ default_branch: 'main' }))
      .on('/repos/acme/ops$', ok({ default_branch: 'main' }))
    const out = await checks(config, gh)
    const mode = (repo: string): CheckResult | undefined =>
      out.find((c) => c.id === `approval.mode.${repo}`)
    assert.equal(mode('acme/api'), undefined)
    assert.equal(mode('acme/docs'), undefined)
    assert.ok(mode('acme/web')?.message.includes('approval_mode is lenient'))
    assert.ok(mode('acme/ops')?.message.includes('approval_mode is strict'))
  })

  it('shows sensitive_files and unusual_files only for a repository that sets them to hold', async () => {
    const config = `${ONE}[repos."acme/web"]\napprove = true\nsensitive_files = "hold"\nunusual_files = "hold"\n`
    const gh = github('acme/api', ok(dismiss), notProtected).on(
      '/repos/acme/web$',
      ok({ default_branch: 'main' }),
    )
    const out = await checks(config, gh)
    const find = (kind: string, repo: string): CheckResult | undefined =>
      out.find((c) => c.id === `approval.${kind}.${repo}`)
    assert.equal(find('sensitive', 'acme/api'), undefined)
    assert.equal(find('unusual', 'acme/api'), undefined)
    assert.ok(find('sensitive', 'acme/web')?.message.includes('sensitive_files is hold'))
    assert.ok(find('unusual', 'acme/web')?.message.includes('unusual_files is hold'))
  })

  it('is unreadable, with no request, for a repository name that is not a repository', async () => {
    for (const name of ['acme/..', 'acme/.']) {
      const gh = new FakeGithub()
      const [r] = await checks(`${PIN}[repos."${name}"]\napprove = true\n`, gh)
      assert.equal(r?.id, `approval.stale.${name}`)
      assert.equal(r?.status, 'warn')
      assert.ok(r?.message.includes('could not be read'))
      assert.equal(gh.calls.length, 0)
    }
  })

  it('catches only a failure to read the file; a failure of the strict reader propagates', async () => {
    const base = fakePorts()
    const withApp = (app: Partial<typeof base.app>): Promise<CheckResult[]> =>
      approvalChecks({ ...base, app: { ...base.app, ...app } })
    const text = () => Promise.resolve({ kind: 'text' as const, text: ONE })
    assert.deepEqual(await withApp({ readConfig: () => Promise.reject(new Error('disk')) }), [])
    await assert.rejects(
      withApp({
        readConfig: text,
        systemTimeZone: () => {
          throw new Error('no zone')
        },
      }),
      /no zone/,
    )
  })

  it('adds nothing without a readable config or an approving repository', async () => {
    const gh = new FakeGithub()
    assert.deepEqual(await checks(null, gh), [])
    assert.deepEqual(await checks(`${PIN}[repos."acme/api"]\n`, gh), [])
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

describe('doctor: a repository whose rules require workflows', () => {
  const found = async (rules: unknown[]): Promise<CheckResult | undefined> => {
    const out = await checks(ONE, github('acme/api', ok(rules), notProtected))
    return out.find((c) => c.id === 'approval.workflows.acme/api')
  }

  it('says which workflows an approval needs', async () => {
    assert.deepEqual(await found([workflowsRule(GUARD, '.github/workflows/scan.yml')]), {
      id: 'approval.workflows.acme/api',
      status: 'ok',
      message:
        'acme/api: its default branch requires workflows to pass (guard.yml, scan.yml); PRowlet approves only when the newest run GitHub started for each on the head succeeded. A skipped or neutral run does not count.',
      fix: null,
      details: [],
    })
  })

  it('says it never approves where a merge rule cannot be checked, with or without workflows', async () => {
    for (const rules of [
      [{ type: 'workflows', parameters: {} }],
      [workflowsRule(GUARD), { type: 'code_scanning' }],
      [{ type: 'code_scanning' }],
      [{ type: 'required_deployments' }],
    ]) {
      const out = await checks(ONE, github('acme/api', ok(rules), notProtected))
      assert.equal(
        out.find((c) => c.id === 'approval.workflows.acme/api'),
        undefined,
      )
      const r = out.find((c) => c.id === 'approval.merge_rules.acme/api')
      assert.equal(r?.status, 'warn')
      assert.equal(
        r?.message,
        'acme/api: its default branch has merge rules PRowlet cannot check (code_scanning, required_deployments or a workflows rule it cannot read), so it never approves there.',
      )
    }
  })

  it('says nothing where no rule requires a workflow', async () => {
    assert.equal(await found([]), undefined)
  })
})

describe('prowlet doctor with an approving repository', () => {
  async function doctor(config: string, gh: FakeGithub) {
    const r = await rig()
    r.files.files.set(CONFIG, { text: config, mode: 0o600 })
    const ports = { ...r.ports, app: { ...r.ports.app, github: () => gh } }
    const out: string[] = []
    const code = await main(
      ['doctor', '--json'],
      { out: (t) => out.push(t), err: () => undefined },
      ports,
      {
        version: '0',
      },
    )
    const report = JSON.parse(out.join('')) as { checks: CheckResult[] }
    return { code, checks: report.checks }
  }

  it('lists the approval result, and its warning changes no other result or the exit code', async () => {
    const without = await doctor(`${PIN}[repos."acme/api"]\n`, new FakeGithub())
    const gh = github('acme/api', ok(observedRules), notProtected)
    const withApproval = await doctor(ONE, gh)
    const found = withApproval.checks.find((c) => c.id === 'approval.stale.acme/api')
    assert.equal(withApproval.checks.find((c) => c.id === 'approval.hold.acme/api')?.status, 'ok')
    assert.equal(found?.status, 'warn')
    assert.equal(
      without.checks.some((c) => c.id.startsWith('approval.')),
      false,
    )
    const others = withApproval.checks.filter((c) => !c.id.startsWith('approval.'))
    assert.deepEqual(others, without.checks)
    assert.equal(withApproval.code, without.code)
  })
})
