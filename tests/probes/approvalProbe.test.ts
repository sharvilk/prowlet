// The approval probe's pure part: it refuses any repository that is not a throwaway one before anything
// is asked of GitHub. And a scan that the probe is run by nothing here: no workflow, no package script and no test starts it.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'

type Parsed =
  | {
      repo: string
      number: number
      account: string
      owner: string | null
      waitMinutes: number
      pollSeconds: number
    }
  | { error: string }
type Lib = {
  THROWAWAY_SUFFIX: string
  ACCOUNT_LOGIN: RegExp
  USAGE: string
  parseArgs(argv: string[]): Parsed
  ownerProblem(repo: string, login: unknown, explicitOwner: string | null): string | null
}

const ROOT = join(import.meta.dirname, '..', '..', '..')
const lib = (await import(
  pathToFileURL(join(ROOT, 'scripts', 'approval-probe-lib.mjs')).href
)) as Lib

const args = (repo: string, ...rest: string[]): string[] => [
  '--repo',
  repo,
  '--pr',
  '7',
  '--account',
  'octo-owner',
  ...rest,
]
const ok = (argv: string[]): Extract<Parsed, { repo: string }> => {
  const parsed = lib.parseArgs(argv)
  assert.ok('repo' in parsed, JSON.stringify(parsed))
  return parsed
}
const error = (argv: string[]): string => {
  const parsed = lib.parseArgs(argv)
  assert.ok('error' in parsed, JSON.stringify(parsed))
  return parsed.error
}

describe('the approval probe: which repositories it touches', () => {
  it('takes a repository whose name ends in -approval-test, with the defaults for the wait', () => {
    assert.deepEqual(ok(args('Owl/Scratch-approval-test')), {
      repo: 'owl/scratch-approval-test',
      number: 7,
      account: 'octo-owner',
      owner: null,
      waitMinutes: 10,
      pollSeconds: 15,
    })
    assert.equal(
      ok(args('a/b.c_d-approval-test', '--wait-minutes', '3', '--poll-seconds', '5')).waitMinutes,
      3,
    )
  })

  it('refuses every other repository before anything else', () => {
    for (const repo of [
      'acme/api',
      'acme/approval-test',
      'acme/x-approval-test-2',
      'acme/x-Approval-Test',
      'acme/x-approval-testing',
      'acme/-approval-test',
      'x-approval-test/api',
      'acme/api/x-approval-test',
      'acme/x-approval-test ',
    ]) {
      const message = error(args(repo))
      assert.ok(message.length > 0, repo)
    }
    assert.match(
      error(args('acme/api')),
      /refusing acme\/api: the probe only touches a repository whose name ends in -approval-test/,
    )
    assert.match(error(args('acme/-approval-test')), /refusing/)
  })

  it('refuses a bad pull request number, an unknown or repeated option, and a missing value', () => {
    assert.match(
      error(['--repo', 'a/b-approval-test', '--pr', '0', '--account', 'x']),
      /pull request number/,
    )
    assert.match(
      error(['--repo', 'a/b-approval-test', '--pr', 'x', '--account', 'x']),
      /pull request number/,
    )
    assert.match(error(['--repo', 'a/b-approval-test']), /usage/)
    assert.match(error(['--pr', '3']), /usage/)
    assert.match(error([...args('a/b-approval-test'), '--force', 'yes']), /unknown argument/)
    assert.match(error([...args('a/b-approval-test'), '--pr', '8']), /once/)
    assert.match(error(['--repo']), /needs one value/)
    assert.match(error(args('a/b-approval-test', '--wait-minutes', '0')), /--wait-minutes/)
    assert.match(error(args('a/b-approval-test', '--poll-seconds', '601')), /--poll-seconds/)
  })
})

describe('the approval probe: the account whose token it uses', () => {
  const bare = ['--repo', 'owl/x-approval-test', '--pr', '7']

  it('needs --account, and prints the usage line without it', () => {
    assert.equal(error(bare), lib.USAGE)
  })

  it('refuses a login that is not one, and keeps one that is', () => {
    for (const login of ['-flag', 'a b', 'a/b', '', 'x'.repeat(40), '$(id)']) {
      assert.match(
        error([...bare, '--account', login]),
        /--account must be a GitHub login|needs one value/,
        login,
      )
    }
    assert.equal(ok([...bare, '--account', 'Octo_Owner-1']).account, 'Octo_Owner-1')
  })

  it('uses the same login rule as the pinned account', () => {
    const src = readFileSync(join(ROOT, 'src', 'core', 'github-parse.ts'), 'utf8')
    const rule = /export const USER_LOGIN = (\/.*\/)$/m.exec(src)?.[1]
    assert.equal(String(lib.ACCOUNT_LOGIN), rule)
  })

  it('hands the login to the token source', () => {
    const probe = readFileSync(join(ROOT, 'scripts', 'approval-probe.mjs'), 'utf8')
    assert.match(probe, /account: \(\) => account,/)
  })
})

describe('the approval probe: whose repository it touches', () => {
  it('takes the signed-in account’s own repository, or one whose owner is named with --owner', () => {
    assert.equal(lib.ownerProblem('owl/x-approval-test', 'Owl', null), null)
    assert.equal(lib.ownerProblem('owl/x-approval-test', 'someone', 'owl'), null)
    assert.equal(ok(args('Owl/x-approval-test', '--owner', 'OWL')).owner, 'owl')
  })

  it('refuses another account’s repository without --owner, and --owner that names someone else', () => {
    assert.match(
      lib.ownerProblem('owl/x-approval-test', 'someone', null) ?? '',
      /refusing owl\/x-approval-test/,
    )
    assert.match(lib.ownerProblem('owl/x-approval-test', null, null) ?? '', /refusing/)
    assert.match(lib.ownerProblem('owl/x-approval-test', 'someone', 'else') ?? '', /refusing/)
    assert.match(error(args('owl/x-approval-test', '--owner', 'else')), /is not the owner of/)
  })
})

describe('the approval probe is run by hand, never by the repository', () => {
  const NAME = /approval-probe\.mjs/

  it('no workflow, package script or test starts it', () => {
    const workflows = readdirSync(join(ROOT, '.github', 'workflows')).map((f) =>
      join(ROOT, '.github', 'workflows', f),
    )
    for (const file of [...workflows, join(ROOT, 'package.json')]) {
      assert.ok(!NAME.test(readFileSync(file, 'utf8')), file)
    }
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
      )
    for (const file of walk(join(ROOT, 'tests')).filter((f) => f.endsWith('.ts'))) {
      if (file.endsWith('approvalProbe.test.ts')) continue
      assert.ok(!NAME.test(readFileSync(file, 'utf8')), file)
    }
  })

  it('is documented in the scripts README, with the refusal and the one thing it needs', () => {
    const text = readFileSync(join(ROOT, 'scripts', 'README.md'), 'utf8')
    assert.ok(NAME.test(text))
    assert.ok(text.includes('-approval-test'))
  })
})
