// The release-environment check (scripts/check-release-gate.mjs): the real recorded responses pass, and each guard
// fails when its own field is changed.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const OWNER = 'sharvilk'

type Json = Record<string, unknown>
type Gate = {
  checkReleaseGate(input: { environment: unknown; policies: unknown; owner: string }): string[]
  main(
    env: Record<string, string | undefined>,
    fetchImpl: (url: string, init: { headers: Record<string, string> }) => Promise<unknown>,
  ): Promise<number>
}
const gate = (await import(
  pathToFileURL(join(ROOT, 'scripts', 'check-release-gate.mjs')).href
)) as Gate

const fixture = (name: string): Json =>
  JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'release', name), 'utf8')) as Json
const clone = <T>(value: T): T => structuredClone(value)

const check = (environment: unknown, policies: unknown, owner = OWNER): string[] =>
  gate.checkReleaseGate({ environment, policies, owner })

describe('checkReleaseGate', () => {
  const environment = fixture('environment.json')
  const policies = fixture('deployment-branch-policies.json')

  it('passes the real recorded responses', () => {
    assert.deepEqual(check(environment, policies), [])
  })

  it('fails when the environment does not exist', () => {
    assert.match(
      check({ message: 'Not Found', status: '404' }, policies).join('\n'),
      /does not exist/,
    )
    assert.match(check(undefined, policies).join('\n'), /does not exist/)
    assert.match(check(null, policies).join('\n'), /does not exist/)
  })

  it('fails when there is no required reviewers rule, or it does not list the owner', () => {
    const none = clone(environment)
    none.protection_rules = []
    assert.match(check(none, policies).join('\n'), /no required reviewers rule/)

    assert.match(
      check(environment, policies, 'someone-else').join('\n'),
      /do not list the owner someone-else/,
    )

    const team = clone(environment) as { protection_rules: { reviewers: { type: string }[] }[] }
    for (const rule of team.protection_rules) for (const r of rule.reviewers ?? []) r.type = 'Team'
    assert.match(check(team, policies).join('\n'), /do not list the owner/)
  })

  it('accepts the owner login in any letter case', () => {
    assert.deepEqual(check(environment, policies, 'SharvilK'), [])
  })

  it('fails when administrators can bypass, or the field is missing', () => {
    const bypass = clone(environment)
    bypass.can_admins_bypass = true
    assert.match(check(bypass, policies).join('\n'), /can_admins_bypass/)
    delete bypass.can_admins_bypass
    assert.match(check(bypass, policies).join('\n'), /can_admins_bypass/)
  })

  it('fails unless deployments are custom policies only', () => {
    const protectedBranches = clone(environment)
    protectedBranches.deployment_branch_policy = {
      protected_branches: true,
      custom_branch_policies: false,
    }
    assert.match(check(protectedBranches, policies).join('\n'), /custom policies/)

    const both = clone(environment)
    both.deployment_branch_policy = { protected_branches: true, custom_branch_policies: true }
    assert.match(check(both, policies).join('\n'), /custom policies/)

    const anyBranch = clone(environment)
    anyBranch.deployment_branch_policy = null
    assert.match(check(anyBranch, policies).join('\n'), /custom policies/)

    const extra = clone(environment)
    extra.deployment_branch_policy = {
      protected_branches: false,
      custom_branch_policies: true,
      other: 1,
    }
    assert.match(check(extra, policies).join('\n'), /custom policies/)
  })

  it('fails unless there is exactly one policy, a tag policy for v*.*.*', () => {
    const base = policies.branch_policies as Json[]
    const second = {
      ...policies,
      total_count: 2,
      branch_policies: [...base, { name: 'main', type: 'branch' }],
    }
    assert.match(
      check(environment, second).join('\n'),
      /2 deployment policies, expected exactly one/,
    )

    const empty = { total_count: 0, branch_policies: [] }
    assert.match(check(environment, empty).join('\n'), /0 deployment policies/)

    const branch = { ...policies, branch_policies: [{ ...base[0], type: 'branch' }] }
    assert.match(check(environment, branch).join('\n'), /not a tag policy/)

    const wrong = { ...policies, branch_policies: [{ ...base[0], name: 'v*' }] }
    assert.match(check(environment, wrong).join('\n'), /tag pattern "v\*", expected "v\*\.\*\.\*"/)

    assert.match(check(environment, { message: 'Not Found' }).join('\n'), /could not be read/)
  })

  it('fails closed without an owner login', () => {
    assert.equal(check(environment, policies, '').length, 1)
  })
})

describe('check-release-gate command', () => {
  const env = { RELEASE_GATE_REPO: 'sharvilk/prowlet', RELEASE_GATE_OWNER: OWNER }
  const answer = (status: number, text: string) => ({ status, text: async () => text })
  const serve =
    (environment: string, policies: string, seen: string[] = [], environmentStatus = 200) =>
    async (url: string, init: { headers: Record<string, string> }) => {
      seen.push(`${url} ${init.headers.Authorization ?? 'anonymous'}`)
      return url.endsWith('/deployment-branch-policies')
        ? answer(200, policies)
        : answer(environmentStatus, environment)
    }
  const text = (name: string): string =>
    readFileSync(join(ROOT, 'tests', 'fixtures', 'release', name), 'utf8')

  const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    const { log, error } = console
    console.log = () => undefined
    console.error = () => undefined
    try {
      return await run()
    } finally {
      console.log = log
      console.error = error
    }
  }

  it('exits 0 for the recorded responses and sends the token as a bearer', async () => {
    const seen: string[] = []
    const code = await quietly(() =>
      gate.main(
        { ...env, GITHUB_TOKEN: 'tok' },
        serve(text('environment.json'), text('deployment-branch-policies.json'), seen),
      ),
    )
    assert.equal(code, 0)
    assert.deepEqual(seen, [
      'https://api.github.com/repos/sharvilk/prowlet/environments/release Bearer tok',
      'https://api.github.com/repos/sharvilk/prowlet/environments/release/deployment-branch-policies Bearer tok',
    ])
  })

  it('reads anonymously without a token', async () => {
    const seen: string[] = []
    await quietly(() =>
      gate.main(
        env,
        serve(text('environment.json'), text('deployment-branch-policies.json'), seen),
      ),
    )
    assert.ok(seen.every((line) => line.endsWith(' anonymous')))
  })

  it('retries anonymously when the token is refused', async () => {
    const seen: string[] = []
    let first = true
    const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers.Authorization ?? 'anonymous')
      if (first && init.headers.Authorization) {
        first = false
        return answer(403, '{"message":"Resource not accessible by integration"}')
      }
      return url.endsWith('/deployment-branch-policies')
        ? answer(200, text('deployment-branch-policies.json'))
        : answer(200, text('environment.json'))
    }
    assert.equal(await quietly(() => gate.main({ ...env, GITHUB_TOKEN: 'tok' }, fetchImpl)), 0)
    assert.deepEqual(seen.slice(0, 2), ['Bearer tok', 'anonymous'])
  })

  it('exits 1 on a problem', async () => {
    const bad = JSON.parse(text('environment.json')) as Json
    bad.can_admins_bypass = true
    const code = await quietly(() =>
      gate.main(env, serve(JSON.stringify(bad), text('deployment-branch-policies.json'))),
    )
    assert.equal(code, 1)
  })

  it('exits 2 for a non-200, malformed JSON, a network error or missing settings', async () => {
    const policies = text('deployment-branch-policies.json')
    assert.equal(
      await quietly(() => gate.main(env, serve('{"message":"Not Found"}', policies, [], 404))),
      2,
    )
    assert.equal(await quietly(() => gate.main(env, serve('{not json', policies))), 2)
    const down = async () => {
      throw new Error('offline')
    }
    assert.equal(await quietly(() => gate.main(env, down)), 2)
    assert.equal(await quietly(() => gate.main({}, serve('{}', '{}'))), 2)
    assert.equal(
      await quietly(() =>
        gate.main({ ...env, RELEASE_GATE_REPO: 'not a repo' }, serve('{}', '{}')),
      ),
      2,
    )
  })
})
