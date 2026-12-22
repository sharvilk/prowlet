import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { checkoutPathsCommand, pathsInIndex } from '../../src/core/checkout.js'
import { withCheckout } from '../../src/core/runner.js'
import type { ReviewDeps } from '../../src/core/runner.js'
import { findViolations } from '../../src/core/sanitize.js'
import type { TreeEntry, Violation } from '../../src/core/sanitize.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { nodeProgramFinder } from '../../src/ports/program.js'
import { nodeWorkspace } from '../../src/ports/workspace.js'
import { git, hostileRepo, scratch } from '../hostileFixture.js'

const env = { PATH: process.env.PATH }
let dir = ''

before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const depsFor = (temp: string, processes: ProcessPort = nodeProcesses): ReviewDeps => ({
  processes,
  workspace: nodeWorkspace(processes, env, temp),
  env,
  programs: nodeProgramFinder,
})

type Seen = { entries: TreeEntry[]; violations: Violation[]; inert: string | null }

/** The tree after the sanitizer ran, plus the text of the renamed instruction file, read before the folder goes. */
async function checkedOut(
  temp: string,
  repo: string,
  commit: string,
  only: readonly string[] | undefined,
): Promise<Seen | null> {
  const deps = depsFor(temp)
  const result = await withCheckout(
    deps,
    { repoDir: repo, commit, ...(only === undefined ? {} : { only }) },
    async (root): Promise<{ seen: Seen; cleanupWarning?: string }> => {
      const entries = await deps.workspace.list(root)
      const inert = await readFile(join(root, 'prowlet-inert-CLAUDE.md'), 'utf8').catch(() => null)
      return { seen: { entries, violations: findViolations(entries), inert } }
    },
  )
  return 'seen' in result ? result.seen : null
}

describe('the narrowed checkout', () => {
  it('writes only the named files, and an instruction file, a link and a hidden instruction name are refused as in a review', async () => {
    const fixture = await hostileRepo(join(dir, 'narrow'))
    const result = await checkedOut(
      join(dir, 'narrow-temp'),
      join(fixture.repo, '.git'),
      fixture.head,
      [
        'src/app.js',
        'CLAUDE.md',
        '.env',
        'notes-link.txt',
        '.claude/settings.json',
        'does/not/exist.ts',
      ],
    )
    assert.ok(result)
    if (result === null) return
    const paths = result.entries.map((e) => e.path)
    assert.ok(paths.includes('src/app.js'), 'the changed file is there')
    assert.equal(paths.includes('src/deep/util.js'), false, 'a file outside the diff is absent')
    assert.equal(paths.includes('src/environment.ts'), false)
    assert.equal(paths.includes('CLAUDE.md'), false, 'the instruction file is absent')
    assert.equal(paths.includes('.env'), false, 'the hidden instruction name is absent')
    assert.equal(paths.includes('.claude/settings.json'), false)
    assert.equal(
      paths.some((p) => p === 'notes-link.txt'),
      false,
      'a link is removed',
    )
    assert.ok(paths.includes('prowlet-inert-CLAUDE.md'), 'its text stays readable as data')
    assert.match(result.inert ?? '', /MARKER-CLAUDEMD-ROOT/)
    assert.deepEqual(result.violations, [])
  })

  it('writes nothing for an empty list, and the whole tree when no list is given', async () => {
    const fixture = await hostileRepo(join(dir, 'whole'))
    const none = await checkedOut(
      join(dir, 'whole-temp'),
      join(fixture.repo, '.git'),
      fixture.head,
      [],
    )
    assert.ok(none)
    assert.deepEqual(none.entries, [])
    const all = await checkedOut(
      join(dir, 'whole-temp'),
      join(fixture.repo, '.git'),
      fixture.head,
      undefined,
    )
    assert.ok(all)
    assert.ok(all.entries.some((e) => e.path === 'src/deep/util.js'))
  })

  it('names files literally: a pattern character or a leading dash selects only that file', async () => {
    const repo = join(dir, 'literal')
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q', '.')
    for (const name of ['star*.txt', '-dash.txt', 'plain.txt', 'starX.txt']) {
      await writeFile(join(repo, name), `${name}\n`)
    }
    await git(repo, 'add', '.')
    await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one')
    const head = await git(repo, 'rev-parse', 'HEAD')
    const result = await checkedOut(join(dir, 'literal-temp'), join(repo, '.git'), head, [
      'star*.txt',
      '-dash.txt',
    ])
    assert.ok(result)
    if (result === null) return
    assert.deepEqual(result.entries.map((e) => e.path).sort(), ['-dash.txt', 'star*.txt'])
  })
})

describe('the narrowed checkout with hostile or failing input', () => {
  const repoWith = async (name: string, files: Record<string, string>) => {
    const repo = join(dir, name)
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q', '.')
    for (const [file, text] of Object.entries(files)) await writeFile(join(repo, file), text)
    await git(repo, 'add', '.')
    await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one')
    return { gitDir: join(repo, '.git'), head: await git(repo, 'rev-parse', 'HEAD') }
  }

  it('writes only paths the commit has, literally: a parent path, an absolute path and a newline in a name', async () => {
    const { gitDir, head } = await repoWith('hostile-names', {
      'ok.txt': 'ok\n',
      'new\nline.txt': 'nl\n',
      'other.txt': 'other\n',
    })
    const result = await checkedOut(join(dir, 'hostile-names-temp'), gitDir, head, [
      '../ok.txt',
      '../../etc/passwd',
      '/etc/passwd',
      './ok.txt',
      'new\nline.txt',
      'ok.txt',
    ])
    assert.ok(result)
    assert.deepEqual(result.entries.map((e) => e.path).sort(), ['new\nline.txt', 'ok.txt'])
  })

  const ranWith = (over: Partial<Ran>): Ran => ({
    exit: { code: 0, signal: null },
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
    ...over,
  })
  const breakListing = (over: Partial<Ran>): ProcessPort => ({
    run: (file, args, options) =>
      args.includes('ls-files')
        ? Promise.resolve(ranWith(over))
        : nodeProcesses.run(file, args, options),
  })

  it('fails the checkout, and leaves no folder, when the index listing fails, is cut or is stopped', async () => {
    const { gitDir, head } = await repoWith('listing', { 'ok.txt': 'ok\n' })
    for (const [name, over] of [
      ['fails', { exit: { code: 1, signal: null } }],
      ['is cut', { truncated: true }],
      ['is stopped', { aborted: true }],
    ] as const) {
      const temp = join(dir, `listing-${name.replace(' ', '-')}`)
      const deps = depsFor(temp, breakListing(over))
      const result = await withCheckout(
        deps,
        { repoDir: gitDir, commit: head, only: ['ok.txt'] },
        async () => ({}),
      )
      assert.ok('ok' in result && result.ok === false, name)
      if ('failure' in result)
        assert.equal(result.failure.kind, name === 'is stopped' ? 'aborted' : 'checkout-failed')
      const left = await readdir(join(temp, 'prowlet-workspaces')).catch(() => [])
      assert.deepEqual(left, [], `${name}: no run folder is left`)
    }
  })
})

describe('a failed narrowed write', () => {
  const ran = (code: number): Ran => ({
    exit: { code, signal: null },
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  })

  it('judges long names only among the paths it wrote', async () => {
    const repo = join(dir, 'long-name')
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q', '.')
    await writeFile(join(repo, 'ok.txt'), 'ok\n')
    await git(repo, 'add', '.')
    const blob = await git(repo, 'rev-parse', ':ok.txt')
    // An entry whose name no file system takes, put in the index without a file.
    await git(repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},${'n'.repeat(300)}`)
    const tree = await git(repo, 'write-tree')
    const head = await git(
      repo,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit-tree',
      tree,
      '-m',
      'one',
    )
    const failsWrites: ProcessPort = {
      run: (file, args, options) =>
        args.includes('checkout-index')
          ? Promise.resolve(ran(1))
          : nodeProcesses.run(file, args, options),
    }
    const kind = async (only: readonly string[] | undefined) => {
      const deps = depsFor(join(dir, 'long-name-temp'), failsWrites)
      const result = await withCheckout(
        deps,
        { repoDir: join(repo, '.git'), commit: head, ...(only === undefined ? {} : { only }) },
        async () => ({}),
      )
      assert.ok('failure' in result)
      return 'failure' in result ? result.failure.kind : ''
    }
    assert.equal(
      await kind(undefined),
      'unreadable-tree',
      'a whole checkout is refused for the name',
    )
    assert.equal(await kind(['ok.txt']), 'checkout-failed', 'a narrowed one never wrote that name')
    assert.equal(await kind(['n'.repeat(300)]), 'unreadable-tree', 'and is refused when it did')
  })
})

describe('the narrowing helpers', () => {
  it('keeps the wanted paths the index holds, once each, in the order wanted', () => {
    assert.deepEqual(pathsInIndex(['b', 'x', 'a', 'b'], 'a\0b\0c\0'), ['b', 'a'])
    assert.deepEqual(pathsInIndex([], 'a\0'), [])
  })

  it('puts the paths on standard input, NUL separated, never in the arguments', () => {
    const command = checkoutPathsCommand('/run/tree', ['a b', '--x'], { GIT_DIR: '/g' })
    assert.equal(command.stdin, 'a b\0--x\0')
    assert.ok(command.args.includes('--stdin') && command.args.includes('-z'))
    assert.ok(!command.args.includes('a b') && !command.args.includes('--x'))
    assert.ok(command.args.includes('--prefix=/run/tree/'))
    assert.ok(!command.args.includes('--all'))
  })
})
