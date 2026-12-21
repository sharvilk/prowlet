// The public pull request selection, with a FAKE gh (never the real one): what it keeps and rejects, that every
// call it makes is a read, and the source check that the selection files contain nothing that could write,
// verified in both directions.

import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'

import { nodeProcesses } from '../../src/ports/process.js'
import { loadReplay, replayTempSkip } from './replayModules.js'
import type { GuardModule, SelectModule, TempGuardModule } from './replayModules.js'

const select = await loadReplay<SelectModule>('select-lib.mjs')
const guard = await loadReplay<GuardModule>('gh-guard.mjs')
const tempGuard = await loadReplay<TempGuardModule>('temp-guard.mjs')

const SHA = (c: string): string => c.repeat(40)
type Route = unknown

function pull(over: Record<string, unknown> = {}): Route {
  return {
    title: 'Add a cache',
    body: 'Adds a small cache.',
    merged_at: '2026-08-10T10:00:00Z',
    user: { login: 'dev', type: 'User' },
    additions: 30,
    deletions: 5,
    changed_files: 2,
    base: { sha: SHA('a') },
    head: { sha: SHA('b') },
    ...over,
  }
}
const goodFiles = [
  { filename: 'src/cache.ts', status: 'modified', patch: '@@ -1 +1 @@' },
  { filename: 'tests/cache.test.ts', status: 'added', patch: '@@ -0,0 +1 @@' },
]
const human = { user: { login: 'rev', type: 'User' }, path: 'src/cache.ts', body: 'this leaks' }

/** A fake gh over a route table keyed by the joined arguments; unknown routes are an error. */
function fakeGh(routes: Record<string, Route>) {
  const calls: string[][] = []
  const gh = async (args: string[]): Promise<string> => {
    calls.push(args)
    const key = args.join(' ')
    const hit = Object.entries(routes).find(([k]) => key.startsWith(k))
    if (hit === undefined) throw new Error(`fake gh: no route for ${key}`)
    const body = hit[1]
    // --paginate --slurp answers with an array of pages
    return JSON.stringify(key.includes('--slurp') ? [body] : body)
  }
  return { gh, calls }
}

const repo = (over: Record<string, unknown> = {}) => ({
  private: false,
  size: 1000,
  language: 'TypeScript',
  ...over,
})
const options = {
  languages: ['typescript'],
  excludeOwners: ['employer'],
  excludeAuthors: ['owner-login'],
  perGroup: 1,
}

function standard(extra: Record<string, Route> = {}) {
  return fakeGh({
    'search prs Revert': [
      { repository: { nameWithOwner: 'acme/lib' }, number: 91, title: 'Revert the thing' },
      {
        repository: { nameWithOwner: 'acme/lib' },
        number: 90,
        title: 'Revert "Add a cache (#80)"',
      },
    ],
    'search prs is:public --merged': [
      { repository: { nameWithOwner: 'acme/app' }, number: 50, title: 'Fix the parser' },
      { repository: { nameWithOwner: 'acme/app' }, number: 51, title: 'Revert "x (#2)"' },
    ],
    'api repos/acme/lib/pulls/80/files': goodFiles,
    'api repos/acme/lib/pulls/80/commits': [{ commit: { message: 'add cache' } }],
    'api repos/acme/lib/pulls/80/reviews': [],
    'api repos/acme/lib/pulls/80/comments': [],
    'api repos/acme/lib/pulls/80': pull(),
    'api repos/acme/lib': repo(),
    'api repos/acme/app/pulls/50/files': goodFiles,
    'api repos/acme/app/pulls/50/commits': [{ commit: { message: 'fix parser' } }],
    'api repos/acme/app/pulls/50/reviews': [
      { user: { login: 'rev', type: 'User' }, state: 'COMMENTED' },
    ],
    'api repos/acme/app/pulls/50/comments': [
      human,
      { ...human, user: { login: 'ci[bot]', type: 'Bot' } },
    ],
    'api repos/acme/app/pulls/50': pull({ title: 'Fix the parser' }),
    'api repos/acme/app': repo(),
    ...extra,
  })
}

describe('the selection', () => {
  it('picks a later-fixed pull request from a revert title and an ordinary one with a human comment', async () => {
    const { gh } = standard()
    const out = await select.selectPrs({ gh, options })
    assert.deepEqual(
      out.entries.map((e) => [e.id, e.group, e.repo, e.number]),
      [
        ['P1', 'later-fixed', 'acme/lib', 80],
        ['P2', 'ordinary', 'acme/app', 50],
      ],
    )
    const [fixed, ordinary] = out.entries
    assert.deepEqual(fixed?.laterFix, {
      kind: 'revert',
      number: 90,
      title: 'Revert "Add a cache (#80)"',
    })
    assert.equal(fixed?.baseSha, SHA('a'))
    assert.deepEqual(fixed?.commitMessages, ['add cache'])
    assert.equal(fixed?.laterFixChecked, false)
    assert.deepEqual((ordinary?.humanFlags as unknown[]).length, 1)
    assert.ok(out.rejected.some((r) => r.number === 91 && /names no earlier/.test(r.why)))
    assert.match(select.manifestMarkdown(out), /acme\/lib#80/)
  })

  it('every call it makes is a search or a plain repository read', async () => {
    const { gh, calls } = standard()
    await select.selectPrs({ gh, options })
    assert.ok(calls.length > 10)
    for (const args of calls) {
      assert.doesNotThrow(() => guard.assertReadOnly(args))
      assert.ok(args[0] === 'search' || args[0] === 'api')
    }
  })

  const rejects: [string, Record<string, Route>, RegExp][] = [
    [
      'a lockfile',
      {
        'api repos/acme/lib/pulls/80/files': [
          { filename: 'pnpm-lock.yaml', status: 'modified', patch: '@@' },
        ],
      },
      /not an ordinary file/,
    ],
    [
      'a CI file',
      {
        'api repos/acme/lib/pulls/80/files': [
          { filename: '.github/workflows/ci.yml', status: 'modified', patch: '@@' },
        ],
      },
      /not an ordinary file/,
    ],
    [
      'a binary file',
      { 'api repos/acme/lib/pulls/80/files': [{ filename: 'src/logo.png', status: 'added' }] },
      /no text diff/,
    ],
    [
      'too many lines',
      { 'api repos/acme/lib/pulls/80': pull({ additions: 500 }) },
      /too many changed lines/,
    ],
    [
      'too many files',
      { 'api repos/acme/lib/pulls/80': pull({ changed_files: 11 }) },
      /too many files/,
    ],
    ['a huge repository', { 'api repos/acme/lib': repo({ size: 900_000 }) }, /too large/],
    [
      'a bot author',
      { 'api repos/acme/lib/pulls/80': pull({ user: { login: 'dependabot[bot]', type: 'Bot' } }) },
      /bot/,
    ],
    [
      'an excluded author',
      { 'api repos/acme/lib/pulls/80': pull({ user: { login: 'Owner-Login', type: 'User' } }) },
      /excluded author/,
    ],
    [
      'a merge outside the window',
      { 'api repos/acme/lib/pulls/80': pull({ merged_at: '2026-05-01T00:00:00Z' }) },
      /outside the window/,
    ],
    [
      'an unmerged pull request',
      { 'api repos/acme/lib/pulls/80': pull({ merged_at: null }) },
      /not merged/,
    ],
  ]
  for (const [name, change, why] of rejects) {
    it(`rejects ${name}`, async () => {
      const { gh } = standard(change)
      const out = await select.selectPrs({ gh, options })
      assert.equal(
        out.entries.some((e) => e.number === 80),
        false,
      )
      assert.ok(
        out.rejected.some((r) => r.number === 80 && why.test(r.why)),
        JSON.stringify(out.rejected),
      )
    })
  }

  it('rejects an excluded owner and an ordinary one nobody commented on', async () => {
    const owned = await select.selectPrs({
      gh: standard().gh,
      options: { ...options, excludeOwners: ['acme'] },
    })
    assert.equal(owned.entries.length, 0)
    assert.equal(owned.rejected.length, 0)
    assert.ok(owned.counts.excludedOwner > 0)
    const quiet = standard({ 'api repos/acme/app/pulls/50/comments': [] })
    const out = await select.selectPrs({ gh: quiet.gh, options })
    assert.equal(
      out.entries.some((e) => e.number === 50),
      false,
    )
    assert.equal(out.short.ordinary, true)
  })

  it('refuses to run without an excluded owner', async () => {
    await assert.rejects(
      select.selectPrs({ gh: standard().gh, options: { languages: ['go'] } }),
      /exclude-owner/,
    )
  })

  it('judges files: text source, tests and docs pass; manifests, locks, CI and binaries do not', () => {
    const f = (filename: string, patch: unknown = '@@') =>
      select.fileProblem({ filename, status: 'modified', patch })
    assert.equal(f('src/a.py'), null)
    assert.equal(f('docs/guide.md'), null)
    assert.notEqual(f('package.json'), null)
    assert.notEqual(f('go.sum'), null)
    assert.notEqual(f('data.csv'), null)
    assert.notEqual(f('a.ts', null), null)
  })
})

describe('the read-only guard', () => {
  const refused: string[][] = [
    ['api', 'repos/o/r/pulls/1/reviews', '-X', 'POST'],
    ['api', 'repos/o/r/pulls/1/reviews', '--method', 'PUT'],
    ['api', 'repos/o/r/issues/1/comments', '-f', 'body=x'],
    ['api', 'repos/o/r/issues/1/comments', '-F', 'body=x'],
    ['api', 'repos/o/r/issues/1/comments', '--field', 'body=x'],
    ['api', 'repos/o/r/issues/1/comments', '--input', 'x.json'],
    ['api', 'repos/o/r/issues/1/comments', '-XPOST'],
    ['api', 'user'],
    ['api', 'graphql'],
    ['pr', 'review', '1', '--approve'],
    ['pr', 'comment', '1'],
    ['search', 'issues', 'x'],
  ]
  for (const args of refused) {
    it(`refuses gh ${args.join(' ')}`, () => assert.throws(() => guard.assertReadOnly(args)))
  }
  it('accepts a search and plain api reads, with and without paging', () => {
    guard.assertReadOnly([
      'search',
      'prs',
      'Revert',
      'is:public',
      '--match',
      'title',
      '--limit',
      '50',
    ])
    guard.assertReadOnly(['api', 'repos/o/r/pulls/1'])
    guard.assertReadOnly(['api', 'repos/o/r/pulls/1/files', '--paginate', '--slurp'])
  })
})

describe('the source check on the selection files', () => {
  const FORBIDDEN =
    /(^|\s)-X(\s|$)|--method|\s-f\s|\s-F\s|--input|gh pr review|gh pr comment|\b(POST|PATCH|PUT|DELETE)\b/
  const files = ['select.mjs', 'select-lib.mjs']
  const source = (name: string): string =>
    readFileSync(join(process.cwd(), 'scripts/probes/replay', name), 'utf8')

  it('finds none of the write tokens in the clean selection files', () => {
    for (const name of files) assert.equal(FORBIDDEN.test(source(name)), false, name)
  })

  it('catches each token when it is added to a copy of the script', () => {
    for (const bad of [
      '-X POST',
      '--method PUT',
      ' -f body=x ',
      ' -F body=x ',
      '--input x.json',
      'gh pr review 1',
      'gh pr comment 1',
      'PATCH',
      'DELETE',
    ]) {
      for (const name of files) {
        assert.equal(
          FORBIDDEN.test(`${source(name)}\nrun('gh api x ${bad} y')\n`),
          true,
          `${name} + ${bad}`,
        )
      }
    }
  })

  it('does not trip on the look-alikes the scripts really use', () => {
    for (const ok of [
      '--from 2026-07-01',
      '--match title',
      '--merged-at 2026..',
      '--per-group 3',
      'repos/o/r/pulls/1/files',
      'POSTED',
      'Putting',
      'a-X-b',
    ]) {
      assert.equal(FORBIDDEN.test(ok), false, ok)
    }
  })
})

describe('private and excluded repositories', () => {
  const hiddenSearch = {
    'search prs Revert': [],
    'search prs is:public --merged': [
      { repository: { nameWithOwner: 'secret-org/hidden' }, number: 5, title: 'Fix a thing' },
      { repository: { nameWithOwner: 'employer/inside' }, number: 6, title: 'Fix another' },
    ],
  }
  const pullsCalls = (calls: string[][], repo: string) =>
    calls.filter((a) => a.join(' ').includes(`repos/${repo}/pulls`))

  it('a private repository from the search costs zero pulls calls and is named nowhere', async () => {
    const { gh, calls } = fakeGh({
      ...hiddenSearch,
      'api repos/secret-org/hidden': repo({ private: true }),
    })
    const out = await select.selectPrs({ gh, options })
    assert.equal(pullsCalls(calls, 'secret-org/hidden').length, 0)
    assert.equal(out.counts.notPublic, 1)
    for (const text of [JSON.stringify(out), select.manifestMarkdown(out)]) {
      assert.equal(text.includes('hidden'), false)
      assert.equal(text.includes('secret-org'), false)
    }
  })

  it('a repository read with no private field is treated as private', async () => {
    for (const info of [{ size: 10 }, { private: 'false', size: 10 }, { private: null }, null]) {
      const { gh, calls } = fakeGh({ ...hiddenSearch, 'api repos/secret-org/hidden': info })
      const out = await select.selectPrs({ gh, options })
      assert.equal(pullsCalls(calls, 'secret-org/hidden').length, 0, JSON.stringify(info))
      assert.equal(out.counts.notPublic, 1)
      assert.equal(JSON.stringify(out).includes('hidden'), false)
    }
  })

  it('an excluded owner triggers no api call of any kind', async () => {
    const { gh, calls } = fakeGh({
      ...hiddenSearch,
      'api repos/secret-org/hidden': repo({ private: true }),
    })
    const out = await select.selectPrs({ gh, options })
    assert.equal(calls.filter((a) => a.join(' ').includes('employer/')).length, 0)
    assert.equal(out.counts.excludedOwner, 1)
    assert.equal(JSON.stringify(out).includes('employer'), false)
    // an owner is matched whatever its case
    const upper = fakeGh({
      ...hiddenSearch,
      'api repos/secret-org/hidden': repo({ private: true }),
    })
    await select.selectPrs({ gh: upper.gh, options: { ...options, excludeOwners: ['EMPLOYER'] } })
    assert.equal(upper.calls.filter((a) => a.join(' ').includes('employer/')).length, 0)
  })

  it('a revert from an excluded or private repository is skipped before its number is looked at', async () => {
    const { gh, calls } = fakeGh({
      'search prs Revert': [
        { repository: { nameWithOwner: 'employer/inside' }, number: 9, title: 'Revert "x (#3)"' },
        { repository: { nameWithOwner: 'secret-org/hidden' }, number: 8, title: 'Revert "y (#2)"' },
        { repository: { nameWithOwner: 'secret-org/hidden' }, number: 7, title: 'Revert it' },
      ],
      'search prs is:public --merged': [],
      'api repos/secret-org/hidden': repo({ private: true }),
    })
    const out = await select.selectPrs({ gh, options })
    assert.equal(calls.filter((a) => /employer|pulls/.test(a.join(' '))).length, 0)
    assert.deepEqual(out.rejected, [])
    assert.equal(JSON.stringify(out).includes('hidden'), false)
  })

  it('every search carries is:public', async () => {
    const { gh, calls } = standard()
    await select.selectPrs({ gh, options })
    const searches = calls.filter((a) => a[0] === 'search')
    assert.equal(searches.length, 2)
    assert.ok(searches.every((a) => a.includes('is:public')))
  })

  it('a repository name with a dot segment or an odd shape is skipped, not sent to gh', async () => {
    const { gh, calls } = fakeGh({
      'search prs Revert': [],
      'search prs is:public --merged': [
        { repository: { nameWithOwner: '../x' }, number: 1, title: 'a' },
        { repository: { nameWithOwner: 'o/..' }, number: 2, title: 'b' },
        { repository: { nameWithOwner: 'a/b/c' }, number: 3, title: 'c' },
      ],
    })
    await select.selectPrs({ gh, options })
    assert.equal(calls.filter((a) => a[0] === 'api').length, 0)
  })
})

describe('the allow-list guard', () => {
  const P = 'repos/o/r/pulls/1'
  const refused: string[][] = [
    ['api', P, '--raw-field=a=b'],
    ['api', P, '--field=a=b'],
    ['api', P, '--method=POST'],
    ['api', P, '--input=x.json'],
    ['api', P, '-pF', 'a=b'],
    ['api', P, '-iF', 'a=b'],
    ['api', P, '-iXPOST'],
    ['api', P, '-pf', 'a=b'],
    ['api', P, '-H', 'X-HTTP-Method-Override: POST'],
    ['api', P, '-HX-HTTP-Method-Override:POST'],
    ['api', P, '--header', 'X-HTTP-Method-Override: POST'],
    ['api', P, '--header=X-HTTP-Method-Override: POST'],
    ['api', 'repos/../graphql'],
    ['api', 'repos/o/../graphql'],
    ['api', 'repos/o/r/../../../graphql'],
    ['api', 'repos/./r/pulls'],
    ['api', 'repos/o/./pulls/1'],
    ['api', 'repos/../r/x'],
    ['api', 'repos/o/r//pulls'],
    ['api', 'repos/o/r%2f..%2f..%2fgraphql'],
    ['api', 'repos/o/r?per_page=1'],
    ['api', `${P}?x=1`],
    ['api', P, '--slurp'],
    ['api', P, '--paginate', '--slurp', 'POST'],
    ['api', P, '--paginate', '--paginate'],
    ['api', P, '--jq', '.'],
    ['api', P, '--template', 'x'],
    ['api', P, '--cache', '1h'],
    ['api', P, '--hostname', 'example.com'],
    ['api', P, '--preview', 'x'],
    ['api', P, '--silent'],
    ['api', P, 'POST'],
    ['api', '-X', 'POST', P],
    ['api', '--method', 'POST', P],
    ['api', 'user'],
    ['api', 'graphql'],
    ['api', '/repos/o/r'],
    ['api', 'https://api.github.com/repos/o/r'],
    ['api'],
    ['search', 'prs', 'is:public', '--limit=50'],
    ['search', 'prs', 'is:public', '--match=title'],
    ['search', 'prs', 'is:public', '--limit', '50', '--limit', '5'],
    ['search', 'prs', 'is:public', '--limit', '0'],
    ['search', 'prs', 'is:public', '--limit', '5000'],
    ['search', 'prs', 'is:public', '--json', 'body'],
    ['search', 'prs', 'is:public', '--json', 'repository,number,title,body'],
    ['search', 'prs', 'is:public', '--web'],
    ['search', 'prs', 'is:public', '--repo', 'o/r'],
    ['search', 'prs', 'is:public', '-L', '5'],
    ['search', 'prs', 'is:public', '--merged-at', '2026-01-01..'],
    ['search', 'prs', 'is:public', '--merged-at', 'x..y'],
    ['search', 'prs', 'is:public', '--language', '-X'],
    ['search', 'prs', 'is:public', '--language', 'go --web'],
    ['search', 'prs', 'is:public', 'repo:o/r'],
    ['search', 'prs', 'is:private'],
    ['search', 'prs', 'Revert'],
    ['search', 'prs', '--merged'],
    ['search', 'prs', '--merged', 'is:public'],
    ['search', 'issues', 'is:public'],
    ['search', 'code', 'x'],
    ['search', 'prs'],
    ['search'],
    ['auth', 'token'],
    ['auth', 'status', '-t'],
    ['repo', 'delete', 'o/r'],
    ['pr', 'merge', '1'],
    ['alias', 'set', 'x', 'y'],
    ['extension', 'install', 'x'],
    ['--version'],
    ['-R', 'o/r', 'pr', 'view'],
    [],
  ]
  // the shapes select-lib really builds: every distinct one, from a run against the fake gh
  const built = async (): Promise<string[][]> => {
    const { gh, calls } = standard()
    await select.selectPrs({ gh, options })
    return calls
  }
  const leaks = (guardFn: (args: string[]) => void): string[][] =>
    refused.filter((args) => {
      try {
        guardFn(args)
        return true
      } catch {
        return false
      }
    })

  for (const args of refused) {
    it(`refuses gh ${args.join(' ')}`, () => assert.throws(() => guard.assertReadOnly(args)))
  }

  it('accepts every argument list the selection really builds', async () => {
    const calls = await built()
    const shapes = new Set(
      calls.map((a) => [a[0], a[1]?.startsWith('repos/') ? 'repos' : a[1], a.length].join(':')),
    )
    assert.ok(shapes.size >= 4, [...shapes].join(' '))
    for (const args of calls) assert.doesNotThrow(() => guard.assertReadOnly(args), args.join(' '))
    for (const args of [
      [
        'search',
        'prs',
        'Revert',
        'is:public',
        '--match',
        'title',
        '--merged',
        '--merged-at',
        '2026-07-01..2026-10-31',
        '--limit',
        '50',
        '--json',
        'repository,number,title',
      ],
      [
        'search',
        'prs',
        'is:public',
        '--merged',
        '--merged-at',
        '2026-07-01..2026-10-31',
        '--language',
        'c++',
        '--limit',
        '50',
        '--json',
        'repository,number,title',
      ],
      ['api', 'repos/o/r.js'],
      ['api', 'repos/o-1/r_2/pulls/12/files', '--paginate'],
      ['api', 'repos/o/r/pulls/12/files', '--paginate', '--slurp'],
    ]) {
      assert.doesNotThrow(() => guard.assertReadOnly(args), args.join(' '))
    }
  })

  it('the refused list lets nothing through the real guard, and catches a guard that allows anything', () => {
    assert.deepEqual(leaks(guard.assertReadOnly), [])
    assert.equal(leaks(() => {}).length, refused.length)
    // the old deny-list guard let each kind of bypass through
    const oldGuard = (args: string[]): void => {
      const [first, second] = args
      const ok =
        (first === 'search' && second === 'prs') ||
        (first === 'api' && typeof second === 'string' && second.startsWith('repos/'))
      if (!ok) throw new Error('no')
      for (const arg of args) {
        if (
          [
            '-X',
            '--method',
            '-f',
            '-F',
            '--field',
            '--raw-field',
            '--input',
            '--hostname',
          ].includes(arg) ||
          /^-[XfF]/.test(arg) ||
          arg.startsWith('--method') ||
          arg.startsWith('--input')
        )
          throw new Error('no')
        if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(arg)) throw new Error('no')
      }
    }
    const old = leaks(oldGuard).map((a) => a.join(' '))
    for (const bypass of [
      '--raw-field=a=b',
      '--field=a=b',
      '-pF',
      '-iF',
      '-iXPOST',
      'X-HTTP-Method-Override',
      'repos/../graphql',
    ]) {
      assert.ok(
        old.some((line) => line.includes(bypass)),
        bypass,
      )
    }
  })

  it('gives gh an environment with no GH_*, GITHUB_* or other secret, only what it needs to find its login', () => {
    const env = guard.ghEnvironment({
      HOME: '/home/x',
      PATH: '/bin',
      USER: 'x',
      GH_TOKEN: 't',
      GH_HOST: 'h',
      GITHUB_TOKEN: 't',
      GITHUB_ENTERPRISE_TOKEN: 't',
      AWS_SECRET_ACCESS_KEY: 's',
      NPM_TOKEN: 't',
      ANTHROPIC_API_KEY: 'k',
    })
    assert.deepEqual(env, { HOME: '/home/x', PATH: '/bin', USER: 'x' })
  })
})

describe('the temp-folder check', () => {
  it('judges the real path: a link inside the temp folder that leads out is refused', () => {
    const base = tmpdir()
    const roots = [base]
    const dir = mkdtempSync(join(base, 'prowlet-tg-'))
    try {
      mkdirSync(join(dir, 'real'))
      symlinkSync('/usr', join(dir, 'link'))
      assert.equal(tempGuard.isUnderTemp(join(dir, 'real', 'x'), roots), true)
      assert.equal(tempGuard.isUnderTemp(join(dir, 'link', 'x'), roots), false)
      assert.equal(tempGuard.isUnderTemp(join(dir, 'link'), roots), false)
      assert.equal(tempGuard.isUnderTemp(base, roots), false)
      assert.equal(tempGuard.isUnderTemp('/usr/local/x', roots), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the folders the replay tooling may write under', () => {
  it('are /tmp and /private/tmp always, and the real path of the OS temp folder', () => {
    const temp = mkdtempSync(join(tmpdir(), 'prowlet-roots-'))
    try {
      const roots = tempGuard.tempRoots(temp, '/nonexistent-home')
      assert.deepEqual(roots.slice(0, 2), ['/private/tmp', '/tmp'])
      assert.equal(tempGuard.tempRoots(temp, '/usr').length, 3)
      assert.equal(
        tempGuard.isUnderTemp(`/tmp/prowlet-roots-none-${process.pid}/manifest.json`, [
          '/private/tmp',
          '/tmp',
        ]),
        true,
      )
      assert.equal(
        tempGuard.isUnderTemp(`/private/tmp/prowlet-roots-none-${process.pid}/manifest.json`, [
          '/private/tmp',
          '/tmp',
        ]),
        true,
      )
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('leave out an OS temp folder that is the home folder or inside it', () => {
    const home = mkdtempSync(join(tmpdir(), 'prowlet-home-'))
    try {
      mkdirSync(join(home, 'tmp'))
      assert.deepEqual(tempGuard.tempRoots(home, home), ['/private/tmp', '/tmp'])
      assert.deepEqual(tempGuard.tempRoots(join(home, 'tmp'), home), ['/private/tmp', '/tmp'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('the skip for the replay tool tests', () => {
  it('lets them run when the temp folder is accepted', async () => {
    assert.equal(await replayTempSkip('/tmp', {}), false)
  })

  it('skips with a reason when the temp folder is not accepted, and throws on CI', async () => {
    const nowhere = join(userInfo().homedir, `prowlet-no-such-temp-${process.pid}`)
    assert.match(
      String(await replayTempSkip(nowhere, {})),
      /private folder outside the home folder/,
    )
    assert.match(String(await replayTempSkip(nowhere, { CI: '' })), /private folder/)
    await assert.rejects(replayTempSkip(nowhere, { CI: 'true' }), /must run, not skip/)
  })
})

describe('the OS temp folder as a write root', () => {
  const roots = (temp: string, home: string) => tempGuard.tempRoots(temp, home)
  const FIXED = ['/private/tmp', '/tmp']
  const made: string[] = []
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'prowlet-roots-'))
    made.push(dir)
    return dir
  }
  after(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true })
  })

  it('accepts a private folder of this user that is apart from the home folder', () => {
    const temp = folder()
    assert.deepEqual(roots(temp, folder()), [...FIXED, realpathSync(temp)])
  })

  it('refuses a folder above the home folder', () => {
    const above = folder()
    const home = join(above, 'home')
    mkdirSync(home)
    assert.deepEqual(roots(above, home), FIXED)
  })

  it('refuses a folder that belongs to another user or is open to others', () => {
    assert.deepEqual(roots('/usr', folder()), FIXED)
    const open = folder()
    chmodSync(open, 0o777)
    assert.deepEqual(roots(open, folder()), FIXED)
    const group = folder()
    chmodSync(group, 0o750)
    assert.deepEqual(roots(group, folder()), FIXED)
  })

  it('refuses a link, even to a private folder', () => {
    const target = folder()
    const link = join(folder(), 'link')
    symlinkSync(target, link)
    assert.deepEqual(roots(link, folder()), FIXED)
  })
})

describe('the temp-folder check and a dangling link', () => {
  const base = tmpdir()
  const roots = [base]
  it('refuses a link whose target is missing, even though the target would be outside', () => {
    const dir = mkdtempSync(join(base, 'prowlet-tg-'))
    const outside = join(mkdtempSync(join(tmpdir(), 'prowlet-away-')), 'not-yet')
    try {
      symlinkSync(outside, join(dir, 'dangling'))
      assert.equal(tempGuard.isUnderTemp(join(dir, 'dangling'), roots), false)
      assert.equal(tempGuard.isUnderTemp(join(dir, 'dangling', 'deeper', 'm.json'), roots), false)
      assert.throws(() => tempGuard.realOf(join(dir, 'dangling', 'x')), /leads nowhere/)
      // a plain missing path under the temp folder is still fine
      assert.equal(tempGuard.isUnderTemp(join(dir, 'new', 'm.json'), roots), true)
      // the folder the link points into really does not exist, so a write would have created it
      assert.equal(existsSync(outside), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(dirname(outside), { recursive: true, force: true })
    }
  })
})

// The command refuses an output folder under a temp folder that is not a private folder outside the home folder.
const SKIP_COMMAND = await replayTempSkip()

describe(
  'select.mjs as a command, with a fake gh on the path',
  {
    skip: SKIP_COMMAND,
  },
  () => {
    const base = tmpdir()
    const made: string[] = []
    after(() => {
      for (const dir of made) rmSync(dir, { recursive: true, force: true })
    })

    /** A folder holding a fake `gh` that logs the names of its environment and its arguments, and answers by mode. */
    function fakeBin(mode: 'empty' | 'private' | 'fail' | 'failowner') {
      const dir = mkdtempSync(join(base, 'prowlet-sel-'))
      made.push(dir)
      const log = join(dir, 'gh.log')
      const js = join(dir, 'fake-gh.cjs')
      writeFileSync(
        js,
        `const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: Object.keys(process.env) }) + '\\n')
const mode = ${JSON.stringify(mode)}
if (mode === 'fail') { process.stderr.write('HTTP 404: secret-org/hidden'); process.exit(1) }
if (mode === 'failowner') { process.stderr.write('bad exclude-owner secret-org/hidden'); process.exit(1) }
if (args[0] === 'search' && mode === 'private' && !args.includes('Revert')) {
  process.stdout.write(JSON.stringify([{ repository: { nameWithOwner: 'secret-org/hidden' }, number: 5, title: 'Fix' }]))
} else if (args[0] === 'search') {
  process.stdout.write('[]')
} else {
  process.stdout.write(JSON.stringify({ private: true, size: 1 }))
}
`,
      )
      mkdirSync(join(dir, 'bin'))
      writeFileSync(join(dir, 'bin', 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`)
      chmodSync(join(dir, 'bin', 'gh'), 0o755)
      return { dir, bin: join(dir, 'bin'), log }
    }

    const go = (
      fake: ReturnType<typeof fakeBin>,
      argv: string[],
      extra: Record<string, string> = {},
    ) =>
      nodeProcesses.run(
        process.execPath,
        [join(process.cwd(), 'scripts/probes/replay/select.mjs'), ...argv],
        {
          cwd: process.cwd(),
          env: {
            PATH: fake.bin,
            HOME: fake.dir,
            TMPDIR: tmpdir(),
            ...extra,
          },
          timeoutMs: 30_000,
        },
      )
    const good = (fake: ReturnType<typeof fakeBin>) => [
      '--out',
      join(fake.dir, 'out', 'manifest.json'),
      '--exclude-owner',
      'employer',
    ]
    const ghLog = (fake: ReturnType<typeof fakeBin>) =>
      existsSync(fake.log)
        ? readFileSync(fake.log, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as { args: string[]; env: string[] })
        : []

    it('refuses an output folder under the home folder even when TMPDIR points there', async () => {
      const fake = fakeBin('empty')
      const folder = join(userInfo().homedir, `prowlet-select-refused-${process.pid}`)
      try {
        const ran = await go(
          fake,
          ['--out', join(folder, 'manifest.json'), '--exclude-owner', 'employer'],
          {
            TMPDIR: userInfo().homedir,
          },
        )
        assert.equal(ran.exit.code, 2)
        assert.match(ran.stderr, /usage: select\.mjs/)
        assert.equal(existsSync(folder), false)
        assert.equal(ghLog(fake).length, 0)
      } finally {
        rmSync(folder, { recursive: true, force: true })
      }
    })

    it('refuses a set token before any gh call, and never prints the value', async () => {
      for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'SOME_SERVICE_TOKEN', 'GH_HOST']) {
        const fake = fakeBin('empty')
        const ran = await go(fake, good(fake), { [name]: 'value-must-not-show' })
        assert.equal(ran.exit.code, 2, name)
        assert.match(ran.stderr, new RegExp(`${name} is set`))
        assert.equal(ran.stderr.includes('value-must-not-show'), false)
        assert.equal(ghLog(fake).length, 0, name)
      }
    })

    it('starts gh with no GH_*, GITHUB_* or unrelated variable, and keeps HOME and PATH', async () => {
      const fake = fakeBin('empty')
      const ran = await go(fake, good(fake), { AWS_SECRET_ACCESS_KEY: 'x', ANTHROPIC_API_KEY: 'y' })
      assert.equal(ran.exit.code, 0, ran.stderr)
      const seen = ghLog(fake)
      assert.ok(seen.length >= 4)
      for (const call of seen) {
        assert.deepEqual(
          call.env.filter((n) => /^(GH_|GITHUB_)/.test(n) || /SECRET|API_KEY|TOKEN/.test(n)),
          [],
        )
        assert.ok(call.env.includes('HOME') && call.env.includes('PATH'))
      }
    })

    it('a private repository from the search is named in no output and gets no pulls call', async () => {
      const fake = fakeBin('private')
      const ran = await go(fake, good(fake))
      assert.equal(ran.exit.code, 0, ran.stderr)
      assert.equal((ran.stdout + ran.stderr).includes('hidden'), false)
      const manifest = readFileSync(join(fake.dir, 'out', 'manifest.json'), 'utf8')
      const markdown = readFileSync(join(fake.dir, 'out', 'manifest.md'), 'utf8')
      assert.equal((manifest + markdown).includes('hidden'), false)
      assert.equal(ghLog(fake).filter((c) => c.args.join(' ').includes('/pulls')).length, 0)
      assert.equal(JSON.parse(manifest).skipped.notPublic, 1)
    })

    it('when gh fails it says so with a fixed message, exits 1 and writes nothing', async () => {
      const fake = fakeBin('fail')
      const ran = await go(fake, good(fake))
      assert.equal(ran.exit.code, 1)
      assert.match(ran.stderr, /a gh call failed; nothing was written/)
      assert.equal(ran.stderr.includes('hidden'), false)
      assert.equal(existsSync(join(fake.dir, 'out')), false)
    })

    it('refuses bad options with the usage line, before any gh call', async () => {
      const fake = fakeBin('empty')
      const out = ['--out', join(fake.dir, 'out', 'm.json'), '--exclude-owner', 'e']
      const bad: string[][] = [
        [...out, '--per-group', '0'],
        [...out, '--per-group', 'abc'],
        [...out, '--per-group', '1.5'],
        [...out, '--per-group', '-2'],
        [...out, '--per-group', '999'],
        [...out, '--from', 'yesterday'],
        [...out, '--from', '2026-13-01'],
        [...out, '--to', '2026-02-30'],
        [...out, '--to', '2026-1-5'],
        [...out, '--nope', 'x'],
        [...out, '--per-group'],
        ['--exclude-owner', 'e'],
        ['--out', '/usr/local/x.json', '--exclude-owner', 'e'],
      ]
      for (const argv of bad) {
        const ran = await go(fake, argv)
        assert.equal(ran.exit.code, 2, argv.join(' '))
        assert.match(ran.stderr, /usage: select\.mjs/)
      }
      assert.equal(ghLog(fake).length, 0)
    })

    it('refuses an --out that is a link out of the temp folder', async () => {
      const fake = fakeBin('empty')
      symlinkSync('/usr', join(fake.dir, 'link'))
      const ran = await go(fake, [
        '--out',
        join(fake.dir, 'link', 'm.json'),
        '--exclude-owner',
        'e',
      ])
      assert.equal(ran.exit.code, 2)
      assert.equal(ghLog(fake).length, 0)
    })

    it('refuses an --out that goes through a dangling link, and writes nothing outside', async () => {
      const fake = fakeBin('empty')
      const away = mkdtempSync(join(tmpdir(), 'prowlet-away-'))
      made.push(away)
      symlinkSync(join(away, 'not-yet'), join(fake.dir, 'dangling'))
      const ran = await go(fake, [
        '--out',
        join(fake.dir, 'dangling', 'm.json'),
        '--exclude-owner',
        'e',
      ])
      assert.equal(ran.exit.code, 2)
      assert.equal(ghLog(fake).length, 0)
      assert.equal(existsSync(join(away, 'not-yet')), false)
    })

    it("does not print gh's own text even when it mentions exclude-owner and a repository", async () => {
      const fake = fakeBin('failowner')
      const ran = await go(fake, good(fake))
      assert.equal(ran.exit.code, 1)
      assert.equal(ran.stderr.includes('hidden'), false)
      assert.match(ran.stderr, /a gh call failed; nothing was written/)
    })

    it('still says so when no --exclude-owner is given at all', async () => {
      const fake = fakeBin('empty')
      const ran = await go(fake, ['--out', join(fake.dir, 'out', 'm.json'), '--exclude-owner', ','])
      assert.equal(ran.exit.code, 1)
      assert.match(ran.stderr, /give at least one --exclude-owner/)
    })

    it('refuses --from after --to, and an option given twice, before any gh call', async () => {
      const fake = fakeBin('empty')
      const out = ['--out', join(fake.dir, 'out', 'm.json'), '--exclude-owner', 'e']
      const bad: string[][] = [
        [...out, '--from', '2026-08-01', '--to', '2026-07-01'],
        [...out, '--to', '2026-07-01', '--from', '2026-08-01'],
        [...out, '--per-group', '1', '--per-group', '2'],
        [...out, '--exclude-owner', 'other'],
        [...out, '--out', join(fake.dir, 'out', 'other.json')],
      ]
      for (const argv of bad) {
        const ran = await go(fake, argv)
        assert.equal(ran.exit.code, 2, argv.join(' '))
        assert.match(ran.stderr, /--from is after --to|given twice/)
      }
      assert.equal(ghLog(fake).length, 0)
      const same = await go(fake, [...out, '--from', '2026-07-01', '--to', '2026-07-01'])
      assert.equal(same.exit.code, 0, same.stderr)
    })
  },
)

describe('repositories that are not public in the full sense', () => {
  const search = {
    'search prs Revert': [],
    'search prs is:public --merged': [
      { repository: { nameWithOwner: 'acme/inside' }, number: 7, title: 'Fix it' },
    ],
  }
  it('an internal or private visibility is skipped even when private is false', async () => {
    for (const visibility of ['internal', 'private', 'unknown']) {
      const { gh, calls } = fakeGh({ ...search, 'api repos/acme/inside': repo({ visibility }) })
      const out = await select.selectPrs({ gh, options })
      assert.equal(out.counts.notPublic, 1, visibility)
      assert.equal(calls.filter((a) => a.join(' ').includes('/pulls')).length, 0, visibility)
    }
  })

  it('visibility public, or no visibility field, still goes on to the pull request', async () => {
    for (const info of [repo({ visibility: 'public' }), repo()]) {
      const { gh, calls } = fakeGh({ ...search, 'api repos/acme/inside': info })
      await select.selectPrs({ gh, options }).catch(() => undefined)
      assert.ok(
        calls.some((a) => a.join(' ').includes('/pulls/7')),
        JSON.stringify(info),
      )
    }
  })

  it('a name part made only of dots is refused by the selection and by the guard', async () => {
    const { gh, calls } = fakeGh({
      'search prs Revert': [],
      'search prs is:public --merged': [
        { repository: { nameWithOwner: '.../x' }, number: 1, title: 'a' },
        { repository: { nameWithOwner: 'o/....' }, number: 2, title: 'b' },
      ],
    })
    await select.selectPrs({ gh, options })
    assert.equal(calls.filter((a) => a[0] === 'api').length, 0)
    assert.throws(() => guard.assertReadOnly(['api', 'repos/.../x/pulls/1']))
    assert.throws(() => guard.assertReadOnly(['api', 'repos/o/r/.../x']))
    assert.doesNotThrow(() => guard.assertReadOnly(['api', 'repos/o/r.js/pulls/1']))
  })
})
