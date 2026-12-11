// The repository settings check (scripts/check-repo-settings.mjs): the real recorded responses pass, and a
// representative change to each item fails. The comparison is pure, so nothing here touches the network or `gh`.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
// The recorded responses are this repository's own; the owner and repository are the identity file's.
const REPO = (
  JSON.parse(readFileSync(join(ROOT, 'release-identity.json'), 'utf8')) as { repository: string }
).repository
const OWNER = REPO.split('/')[0] as string

type Json = Record<string, unknown>
type Input = {
  repo: Json
  actions: Json
  workflow: Json
  forkApproval: Json
  alertsStatus: number
  reporting: Json
  rulesets: Json[]
  environment: Json
  policies: Json
  owner: string
  community: Json
  securityFileStatus: number
  issueTemplates: Json[]
  admins: Json[]
}
type Result = { item: string; problems: string[] }
type Settings = {
  checkSettings(input: Input): Result[]
  parseGhResponse(text: string): { status: number; body: unknown } | null
  main(
    argv: string[],
    get: (path: string) => { status: number; body: unknown },
    root?: string,
  ): number
}
const settings = (await import(
  pathToFileURL(join(ROOT, 'scripts', 'check-repo-settings.mjs')).href
)) as Settings

const dir = join(ROOT, 'tests', 'fixtures', 'release')
const load = (name: string): Json => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Json
const loadList = (name: string): Json[] =>
  JSON.parse(readFileSync(join(dir, name), 'utf8')) as Json[]
const real = (): Input => ({
  repo: load('repo.json'),
  actions: load('actions-permissions.json'),
  workflow: load('actions-workflow.json'),
  forkApproval: load('fork-pr-approval.json'),
  alertsStatus: 204,
  reporting: load('private-vulnerability-reporting.json'),
  rulesets: [load('ruleset-28837552.json'), load('ruleset-28837553.json')],
  environment: load('environment.json'),
  policies: load('deployment-branch-policies.json'),
  owner: OWNER,
  community: load('community-profile.json'),
  securityFileStatus: 200,
  issueTemplates: loadList('contents-issue-template.json'),
  admins: loadList('collaborators-admin.json'),
})

const failing = (input: Input): string[] =>
  settings
    .checkSettings(input)
    .filter((r) => r.problems.length > 0)
    .map((r) => r.item)

/** The value at a dotted path (`rulesets.0.rules`), through objects and arrays. */
const at = (root: unknown, path: string): unknown =>
  (path === '' ? [] : path.split('.')).reduce(
    (value, key) => (value as Record<string, unknown>)[key],
    root,
  )

/** A fresh copy of the real set with one change made to it; returns the items that now fail. */
const mutated = (change: (input: Input) => void): string[] => {
  const input = real()
  change(input)
  return failing(input)
}
/** Sets the value at a dotted path, in a fresh copy of the real set. */
const withValue = (path: string, value: unknown): string[] =>
  mutated((input) => {
    const keys = path.split('.')
    const last = keys.pop() ?? ''
    ;(at(input, keys.join('.')) as Record<string, unknown>)[last] = value
  })
/** Removes the rule of a type from the ruleset at `rulesets.<n>`. */
const withoutRule = (n: number, type: string): string[] =>
  mutated((input) => {
    const set = input.rulesets[n] as { rules: { type: string }[] }
    set.rules = set.rules.filter((r) => r.type !== type)
  })
/** Changes a parameter block of the main ruleset's rule of the given type. */
const withRuleParameter = (type: string, change: (parameters: Json) => void): string[] =>
  mutated((input) => {
    const set = input.rulesets[0] as { rules: { type: string; parameters: Json }[] }
    change(set.rules.find((r) => r.type === type)?.parameters ?? {})
  })

const CHECKS = 'required_status_checks'

describe('checkSettings', () => {
  it('passes the real recorded set, one result per item', () => {
    const results = settings.checkSettings(real())
    assert.deepEqual(
      results.map((r) => r.item),
      [
        'repo',
        'about (description and topics)',
        'community files',
        'admins',
        'actions/permissions',
        'actions/permissions/workflow',
        'fork-pr-contributor-approval',
        'vulnerability-alerts',
        'private-vulnerability-reporting',
        'ruleset "main"',
        'ruleset "release tags"',
        'environment "release"',
      ],
    )
    assert.deepEqual(failing(real()), [])
  })

  it('fails the repo item for each repository setting', () => {
    const changes: [string, unknown][] = [
      ['repo.visibility', 'private'],
      ['repo.allow_merge_commit', true],
      ['repo.allow_rebase_merge', true],
      ['repo.allow_squash_merge', false],
      ['repo.delete_branch_on_merge', false],
      ['repo.security_and_analysis.secret_scanning.status', 'disabled'],
      ['repo.security_and_analysis.secret_scanning_push_protection.status', 'disabled'],
      ['repo.security_and_analysis.dependabot_security_updates.status', 'disabled'],
      ['repo.security_and_analysis', undefined],
    ]
    for (const [path, value] of changes) assert.deepEqual(withValue(path, value), ['repo'], path)
  })

  it('fails the about item without a description or topics', () => {
    const item = ['about (description and topics)']
    assert.deepEqual(withValue('repo.description', ''), item)
    assert.deepEqual(withValue('repo.description', null), item)
    assert.deepEqual(withValue('repo.topics', []), item)
  })

  it('fails the community item for each missing file', () => {
    const item = ['community files']
    for (const key of [
      'readme',
      'license',
      'code_of_conduct_file',
      'contributing',
      'pull_request_template',
    ]) {
      assert.deepEqual(withValue(`community.files.${key}`, null), item, key)
    }
    assert.deepEqual(withValue('securityFileStatus', 404), item, 'no SECURITY.md')
    assert.deepEqual(withValue('issueTemplates', []), item, 'no issue templates')
  })

  it('fails the admins item unless the owner is the only administrator', () => {
    const item = ['admins']
    assert.deepEqual(withValue('admins', []), item)
    assert.deepEqual(withValue('admins.0.login', 'someone-else'), item)
    assert.deepEqual(
      mutated((i) => void i.admins.push({ login: 'second' })),
      item,
    )
  })

  it('fails the Actions items', () => {
    assert.deepEqual(withValue('actions.sha_pinning_required', false), ['actions/permissions'])
    const workflow = ['actions/permissions/workflow']
    assert.deepEqual(withValue('workflow.default_workflow_permissions', 'write'), workflow)
    assert.deepEqual(withValue('workflow.can_approve_pull_request_reviews', true), workflow)
    assert.deepEqual(withValue('forkApproval.approval_policy', 'first_time_contributors'), [
      'fork-pr-contributor-approval',
    ])
  })

  it('fails the alerts and private reporting items', () => {
    assert.deepEqual(withValue('alertsStatus', 404), ['vulnerability-alerts'])
    assert.deepEqual(withValue('reporting.enabled', false), ['private-vulnerability-reporting'])
  })

  it('fails the main ruleset for each rule', () => {
    const item = ['ruleset "main"']
    const admin = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }
    const values: [string, unknown][] = [
      ['rulesets.0.enforcement', 'evaluate'],
      ['rulesets.0.target', 'tag'],
      ['rulesets.0.conditions.ref_name.include', ['refs/heads/main']],
      ['rulesets.0.conditions.ref_name.exclude', ['refs/heads/x']],
      ['rulesets.0.bypass_actors', [admin]],
    ]
    for (const [path, value] of values) assert.deepEqual(withValue(path, value), item, path)
    assert.deepEqual(withoutRule(0, 'deletion'), item, 'no deletion rule')
    assert.deepEqual(withoutRule(0, 'non_fast_forward'), item, 'no force-push rule')
    assert.deepEqual(withoutRule(0, 'pull_request'), item, 'no pull request rule')
    assert.deepEqual(withoutRule(0, CHECKS), item, 'no required checks rule')
    assert.deepEqual(
      mutated((i) => (i.rulesets[0] as { rules: Json[] }).rules.push({ type: 'creation' })),
      item,
      'an extra rule',
    )
    assert.deepEqual(
      withRuleParameter('pull_request', (p) => (p.allowed_merge_methods = ['squash', 'merge'])),
      item,
      'merge methods',
    )
    assert.deepEqual(
      withRuleParameter('pull_request', (p) => delete p.allowed_merge_methods),
      item,
      'no merge methods',
    )
    assert.deepEqual(
      withRuleParameter(CHECKS, (p) => (p[CHECKS] as Json[]).pop()),
      item,
      'a required check removed',
    )
    assert.deepEqual(
      withRuleParameter(CHECKS, (p) => (((p[CHECKS] as Json[])[0] as Json).context = 'build')),
      item,
      'a required check renamed',
    )
    assert.deepEqual(
      withRuleParameter(CHECKS, (p) => (p[CHECKS] as Json[]).push({ context: 'extra' })),
      item,
      'an extra required check',
    )
    assert.deepEqual(
      withRuleParameter(CHECKS, (p) =>
        (p[CHECKS] as Json[]).push({ context: 'build & test (macOS)', integration_id: 15368 }),
      ),
      item,
      'macOS required for merging, though only the release requires it',
    )
    assert.deepEqual(
      mutated((i) => void i.rulesets.splice(0, 1)),
      ['ruleset "main"'],
      'ruleset missing',
    )
    assert.deepEqual(
      mutated((i) => void i.rulesets.push(structuredClone(i.rulesets[0] as Json))),
      item,
      'ruleset duplicated',
    )
  })

  it('fails the release tags ruleset for each rule', () => {
    const item = ['ruleset "release tags"']
    const values: [string, unknown][] = [
      ['rulesets.1.enforcement', 'disabled'],
      ['rulesets.1.target', 'branch'],
      ['rulesets.1.conditions.ref_name.include', ['refs/tags/*']],
      ['rulesets.1.bypass_actors', []],
      ['rulesets.1.bypass_actors.0.actor_id', 4],
      ['rulesets.1.bypass_actors.0.actor_type', 'Team'],
    ]
    for (const [path, value] of values) assert.deepEqual(withValue(path, value), item, path)
    for (const type of ['creation', 'update', 'deletion']) {
      assert.deepEqual(withoutRule(1, type), item, `no ${type} rule`)
    }
    assert.deepEqual(
      mutated((i) => {
        const set = i.rulesets[1] as { bypass_actors: Json[] }
        set.bypass_actors.push({ actor_id: 4, actor_type: 'RepositoryRole', bypass_mode: 'always' })
      }),
      item,
      'a second bypass actor',
    )
  })

  it('fails the environment item through the release gate check', () => {
    const item = ['environment "release"']
    assert.deepEqual(withValue('environment.can_admins_bypass', true), item)
    assert.deepEqual(withValue('policies.branch_policies', []), item)
    assert.deepEqual(
      withValue('owner', 'someone-else'),
      ['admins', ...item],
      'owner not admin or reviewer',
    )
    assert.deepEqual(
      mutated((i) => (i.environment = { message: 'Not Found' })),
      item,
    )
  })
})

describe('parseGhResponse', () => {
  it('reads the status and the JSON body', () => {
    const parsed = settings.parseGhResponse('HTTP/2.0 200 OK\nContent-Type: x\n\n{"a":1}\n')
    assert.deepEqual(parsed, { status: 200, body: { a: 1 } })
  })

  it('reads a 204 with no body, and a body that is not JSON', () => {
    assert.deepEqual(settings.parseGhResponse('HTTP/2.0 204 No Content\nX: y\n\n'), {
      status: 204,
      body: undefined,
    })
    assert.deepEqual(settings.parseGhResponse('HTTP/2.0 200 OK\n\n<html>'), {
      status: 200,
      body: undefined,
    })
  })

  it('returns null when there is no status line', () => {
    assert.equal(settings.parseGhResponse('gh: not logged in'), null)
  })
})

describe('check-repo-settings command', () => {
  const files: Record<string, string> = {
    '': 'repo.json',
    '/actions/permissions': 'actions-permissions.json',
    '/actions/permissions/workflow': 'actions-workflow.json',
    '/actions/permissions/fork-pr-contributor-approval': 'fork-pr-approval.json',
    '/private-vulnerability-reporting': 'private-vulnerability-reporting.json',
    '/rulesets': 'rulesets-list.json',
    '/contents/.github/ISSUE_TEMPLATE': 'contents-issue-template.json',
    '/rulesets/28837552': 'ruleset-28837552.json',
    '/rulesets/28837553': 'ruleset-28837553.json',
    '/community/profile': 'community-profile.json',
    '/contents/SECURITY.md': 'contents-security.json',
    '/collaborators?affiliation=all&permission=admin': 'collaborators-admin.json',
    '/environments/release': 'environment.json',
    '/environments/release/deployment-branch-policies': 'deployment-branch-policies.json',
  }
  const prefix = `/repos/${REPO}`
  const serve =
    (override: Record<string, { status: number; body: unknown }> = {}) =>
    (path: string): { status: number; body: unknown } => {
      const key = path.slice(prefix.length)
      const hit = override[key]
      if (hit) return hit
      if (key === '/vulnerability-alerts') return { status: 204, body: undefined }
      const file = files[key]
      assert.ok(file, `unexpected read ${path}`)
      return { status: 200, body: load(file) }
    }

  const quietly = <T>(run: () => T): { value: T; out: string } => {
    const { log, error } = console
    const lines: string[] = []
    console.log = (line: string) => void lines.push(line)
    console.error = (line: string) => void lines.push(line)
    try {
      return { value: run(), out: lines.join('\n') }
    } finally {
      console.log = log
      console.error = error
    }
  }

  it('is pinned to the recorded repository: the identity file names the repository the responses came from', () => {
    assert.equal(load('repo.json').full_name, REPO)
    assert.equal((load('repo.json').owner as { login: string }).login, OWNER)
  })

  it('exits 2 with a sentence, not a stack, when there is no readable identity file for the default', () => {
    const empty = mkdtempSync(join(tmpdir(), 'prowlet-noidentity-'))
    try {
      const { value, out } = quietly(() =>
        settings.main([], () => assert.fail('nothing is read'), empty),
      )
      assert.equal(value, 2)
      assert.match(
        out,
        /^check-repo-settings: release-identity\.json cannot be read, so there is no default/,
      )
      assert.equal(
        quietly(() => settings.main([REPO], serve(), empty)).value,
        0,
        'a named repository needs no file',
      )
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it('exits 0 and prints ok for every item on the real set', () => {
    const { value, out } = quietly(() => settings.main([], serve()))
    assert.equal(value, 0)
    assert.equal(out.match(/^ok /gm)?.length, 12)
    assert.doesNotMatch(out, /MISMATCH/)
  })

  it('exits 1 and names the item on a mismatch', () => {
    const bad: Json = { ...load('repo.json'), visibility: 'private' }
    const { value, out } = quietly(() =>
      settings.main([], serve({ '': { status: 200, body: bad } })),
    )
    assert.equal(value, 1)
    assert.match(out, /^MISMATCH {2}repo: visibility is "private", expected "public"$/m)
  })

  it('treats a missing environment as a mismatch, not as unreadable', () => {
    const gone = { status: 404, body: { message: 'Not Found' } }
    const { value, out } = quietly(() =>
      settings.main(
        [],
        serve({
          '/environments/release': gone,
          '/environments/release/deployment-branch-policies': gone,
        }),
      ),
    )
    assert.equal(value, 1)
    assert.match(out, /MISMATCH {2}environment "release"/)
  })

  it('exits 2 when something cannot be read, whatever else matches', () => {
    const denied = { status: 403, body: { message: 'Forbidden' } }
    assert.equal(
      quietly(() => settings.main([], serve({ '/actions/permissions': denied }))).value,
      2,
    )
    const noBody = { status: 200, body: undefined }
    assert.equal(quietly(() => settings.main([], serve({ '/rulesets': noBody }))).value, 2)
    const broken = (): never => {
      throw new Error('could not run gh')
    }
    assert.equal(quietly(() => settings.main([], broken)).value, 2)
  })

  it('reports the collaborators list as unreadable, with a clear message, when gh lacks push access', () => {
    const denied = {
      status: 403,
      body: { message: 'Must have push access to view repository collaborators.' },
    }
    const { value, out } = quietly(() =>
      settings.main([], serve({ '/collaborators?affiliation=all&permission=admin': denied })),
    )
    assert.equal(value, 2)
    assert.match(out, /cannot list the repository's collaborators \(it needs push access\)/)
  })

  it('treats a missing SECURITY.md or issue template folder as a mismatch', () => {
    const gone = { status: 404, body: { message: 'Not Found' } }
    const { value, out } = quietly(() =>
      settings.main(
        [],
        serve({ '/contents/SECURITY.md': gone, '/contents/.github/ISSUE_TEMPLATE': gone }),
      ),
    )
    assert.equal(value, 1)
    assert.match(
      out,
      /MISMATCH {2}community files: SECURITY\.md is not on the default branch \(HTTP 404\)/,
    )
    assert.match(out, /MISMATCH {2}community files: \.github\/ISSUE_TEMPLATE has no files/)
  })

  it('exits 2 for a bad argument', () => {
    assert.equal(quietly(() => settings.main(['not a repo'], serve())).value, 2)
    assert.equal(quietly(() => settings.main(['a/b', 'c'], serve())).value, 2)
  })
})

describe('check-repo-settings run through a symlink', () => {
  it('still runs main: a bad argument gives exit 2, not a silent exit 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prowlet-link-'))
    const link = join(dir, 'check.mjs')
    try {
      symlinkSync(join(ROOT, 'scripts', 'check-repo-settings.mjs'), link)
      const run = await nodeProcesses.run('node', [link, 'not a repo'], {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 30_000,
      })
      assert.equal(run.exit.code, 2)
      assert.match(run.stderr, /usage: node scripts\/check-repo-settings\.mjs/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
