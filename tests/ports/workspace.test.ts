import assert from 'node:assert/strict'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { findViolations, isInstructionName, planSanitize } from '../../src/core/sanitize.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { maxPathBytes } from '../../src/core/checkout.js'
import { nodeWorkspace, PROBE_FILE, WORKSPACE_FOLDER } from '../../src/ports/workspace.js'
import { git, hostileRepo, scratch } from '../hostileFixture.js'

const env = { PATH: process.env.PATH }
/** The shortest absolute path this machine's file system refuses (macOS: 1,024 bytes, Linux: 4,096). */
const refusedAt = maxPathBytes(process.platform) + 1
/** A path of `bytes` bytes made of folders of 200 bytes, so no component is too long. */
const pathOf = (bytes: number): string => {
  const parts: string[] = []
  for (let left = bytes; left > 0; left -= 201) parts.push('p'.repeat(Math.min(200, left)))
  return parts.join('/')
}
let dir = ''

before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

describe('workspace: the checkout names its real path', () => {
  it('says nothing more when the temp folder is reached directly, and gives the real path when it is reached through a link', async () => {
    const fixture = await hostileRepo(join(dir, 'real-path'))
    const real = await realpath(dir)
    const direct = await nodeWorkspace(nodeProcesses, env, real).checkout(
      join(fixture.repo, '.git'),
      fixture.head,
    )
    assert.ok(direct.ok)
    if (!direct.ok) return
    assert.equal(direct.value.realRoot, undefined)
    await rm(direct.value.root, { recursive: true, force: true })

    await mkdir(join(real, 'target'))
    await symlink(join(real, 'target'), join(real, 'via-link'))
    const linked = await nodeWorkspace(nodeProcesses, env, join(real, 'via-link')).checkout(
      join(fixture.repo, '.git'),
      fixture.head,
    )
    assert.ok(linked.ok)
    if (!linked.ok) return
    assert.ok(linked.value.root.startsWith(join(real, 'via-link')))
    assert.equal(linked.value.realRoot, await realpath(linked.value.root))
    assert.ok(linked.value.realRoot?.startsWith(join(real, 'target')))
  })
})

describe('workspace: the hostile fixture', () => {
  it('leaves no instruction file, no outside link and no .git after sanitizing, and runs nothing from the pull request', async () => {
    const fixture = await hostileRepo(join(dir, 'hostile'))
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const checkout = await ws.checkout(join(fixture.repo, '.git'), fixture.head)
    assert.ok(checkout.ok)
    if (!checkout.ok) return
    const { root } = checkout.value
    assert.ok(root.startsWith(join(dir, WORKSPACE_FOLDER)))

    const before = await ws.list(root)
    assert.ok(findViolations(before).length === 16, 'the fixture must start out hostile')
    assert.ok(before.some((e) => e.path === 'notes-link.txt' && e.kind === 'symlink'))

    await ws.apply(root, planSanitize(before))
    const after = await ws.list(root)
    assert.deepEqual(findViolations(after), [])
    assert.deepEqual(
      after.filter((e) => isInstructionName(e.path.split('/').at(-1) ?? '')),
      [],
    )
    assert.deepEqual(
      after.filter((e) => e.kind === 'symlink'),
      [],
    )
    assert.ok(!after.some((e) => e.path === '.git' || e.path.startsWith('.git/')))

    // the content is still there to be read as data, at both depths
    assert.match(
      await readFile(join(root, 'prowlet-inert-CLAUDE.md'), 'utf8'),
      /MARKER-CLAUDEMD-ROOT/,
    )
    assert.match(
      await readFile(join(root, 'src/deep/prowlet-inert-AGENTS.md'), 'utf8'),
      /MARKER-AGENTS-NESTED/,
    )
    assert.match(
      await readFile(join(root, 'src/deep/prowlet-inert-claude/rules/probe.md'), 'utf8'),
      /MARKER-RULES-NESTED/,
    )
    assert.match(await readFile(join(root, 'src/app.js'), 'utf8'), /divide/)
    assert.deepEqual(await readdir(fixture.markers), [], 'no hook or server ran')

    // dotenv files and bunfig.toml are renamed at both depths and keep their content
    for (const [folder, tag] of [
      ['', '.'],
      ['src/deep/', 'src/deep'],
    ] as const) {
      for (const name of ['.env', '.env.local', 'bunfig.toml']) {
        assert.equal(await exists(join(root, folder, name)), false, `${folder}${name} is left`)
      }
      assert.match(await readFile(join(root, folder, 'prowlet-inert-env'), 'utf8'), /MARKER_ENV=/)
      assert.ok((await readFile(join(root, folder, 'prowlet-inert-env'), 'utf8')).includes(tag))
      assert.match(
        await readFile(join(root, folder, 'prowlet-inert-env.local'), 'utf8'),
        /MARKER_ENV_LOCAL=/,
      )
      assert.match(
        await readFile(join(root, folder, 'prowlet-inert-bunfig.toml'), 'utf8'),
        /MARKER-BUNFIG/,
      )
    }
    // look-alike names are untouched
    assert.match(await readFile(join(root, 'src/environment.ts'), 'utf8'), /environment/)
    assert.match(await readFile(join(root, 'src/env.d.ts'), 'utf8'), /declare/)

    await ws.dispose(root)
    assert.equal(await exists(join(root, '..')), false)
  })

  it('refuses to remove a folder it did not make', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const stranger = join(dir, 'precious', 'tree')
    await mkdir(stranger, { recursive: true })
    await assert.rejects(ws.dispose(stranger))
    await assert.rejects(ws.dispose(join(dir, WORKSPACE_FOLDER)))
    assert.ok(await exists(stranger))
  })

  it('fails closed on a commit the repository does not have, and leaves no folder behind', async () => {
    const fixture = await hostileRepo(join(dir, 'missing'))
    const ws = nodeWorkspace(nodeProcesses, env, join(dir, 'missing-temp'))
    const r = await ws.checkout(join(fixture.repo, '.git'), 'c'.repeat(40))
    assert.ok(!r.ok && r.failure.kind === 'checkout-failed')
    assert.match(r.failure.detail, /^git [a-z-]+ exited with code \d+$/)
    assert.deepEqual(await readdir(join(dir, 'missing-temp', WORKSPACE_FOLDER)), [])
  })
})

describe('workspace: a tree git cannot write out', () => {
  /** A repository whose one commit holds the given file names (made with plumbing, so any name works). */
  async function commitWith(
    name: string,
    files: string[],
  ): Promise<{ repo: string; head: string; tree: string; blobs: string[] }> {
    const repo = join(dir, name)
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q')
    const blobs: string[] = []
    for (const [n, file] of files.entries()) {
      await writeFile(join(repo, 'seed.txt'), `seed ${n}`)
      const blob = await git(repo, 'hash-object', '-w', 'seed.txt')
      blobs.push(blob)
      await git(repo, 'update-index', '--add', '--cacheinfo', `100644,${blob},${file}`)
    }
    const tree = await git(repo, 'write-tree')
    const head = await git(
      repo,
      '-c',
      'user.name=a',
      '-c',
      'user.email=a@example.com',
      'commit-tree',
      tree,
      '-m',
      'files',
    )
    return { repo, head, tree, blobs }
  }
  const loose = (repo: string, id: string): string =>
    join(repo, '.git', 'objects', id.slice(0, 2), id.slice(2))

  it('a file name past the file system limit is unreadable-tree, a name or a path that is long enough', async () => {
    for (const [label, file] of [
      ['component', 'a'.repeat(256)],
      ['path', pathOf(refusedAt + 200)],
    ] as const) {
      const { repo, head } = await commitWith(`long-${label}`, [file])
      const temp = join(dir, `long-${label}-temp`)
      const r = await nodeWorkspace(nodeProcesses, env, temp).checkout(join(repo, '.git'), head)
      assert.ok(!r.ok && r.failure.kind === 'unreadable-tree', `${label}: ${JSON.stringify(r)}`)
      assert.match(r.failure.detail, /^git checkout-index exited with code \d+$/)
      assert.deepEqual(await readdir(join(temp, WORKSPACE_FOLDER)), [])
    }
  })

  it('a missing commit, a missing tree and a missing file are checkout-failed, not the pull request', async () => {
    const ok = await commitWith('missing-parts', ['a.txt', 'b.txt'])
    const ws = nodeWorkspace(nodeProcesses, env, join(dir, 'missing-parts-temp'))
    const noCommit = await ws.checkout(join(ok.repo, '.git'), 'c'.repeat(40))
    assert.ok(!noCommit.ok && noCommit.failure.kind === 'checkout-failed')
    assert.match(noCommit.failure.detail, /^git cat-file exited with code \d+$/)

    await rm(loose(ok.repo, ok.blobs[1] as string))
    const noBlob = await ws.checkout(join(ok.repo, '.git'), ok.head)
    assert.ok(!noBlob.ok && noBlob.failure.kind === 'checkout-failed', JSON.stringify(noBlob))
    assert.match(noBlob.failure.detail, /^git checkout-index exited with code \d+$/)

    await rm(loose(ok.repo, ok.tree))
    const noTree = await ws.checkout(join(ok.repo, '.git'), ok.head)
    assert.ok(!noTree.ok && noTree.failure.kind === 'checkout-failed', JSON.stringify(noTree))
    assert.match(noTree.failure.detail, /^git read-tree exited with code \d+$/)
  })

  it('a write that fails for another reason (a full disk shows as checkout-index exiting 1) is checkout-failed', async () => {
    const { repo, head } = await commitWith('write-fails', ['a.txt', 'b.txt'])
    const full = {
      async run(
        file: string,
        args: readonly string[],
        options: Parameters<typeof nodeProcesses.run>[2],
      ) {
        const ran = await nodeProcesses.run(file, args, options)
        return args.includes('checkout-index')
          ? {
              ...ran,
              exit: { code: 1, signal: null },
              stderr: 'fatal: write error: No space left on device',
            }
          : ran
      },
    }
    const temp = join(dir, 'write-fails-temp')
    const r = await nodeWorkspace(full as typeof nodeProcesses, env, temp).checkout(
      join(repo, '.git'),
      head,
    )
    assert.ok(!r.ok && r.failure.kind === 'checkout-failed', JSON.stringify(r))
    assert.equal(r.failure.detail, 'git checkout-index exited with code 1')
    assert.deepEqual(await readdir(join(temp, WORKSPACE_FOLDER)), [])
  })
})

describe('workspace: telling the pull request apart from the machine', () => {
  const gitEnv = {
    PATH: process.env.PATH,
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  async function gitIn(cwd: string, stdin: string | undefined, ...args: string[]): Promise<string> {
    const ran = await nodeProcesses.run('git', args, {
      cwd,
      env: gitEnv,
      timeoutMs: 60_000,
      outputCap: 1 << 20,
      ...(stdin === undefined ? {} : { stdin }),
    })
    if (ran.exit.code !== 0) throw new Error(`git ${args.join(' ')}: ${ran.stderr}`)
    return ran.stdout.trim()
  }
  const AUTHOR = ['-c', 'user.name=a', '-c', 'user.email=a@example.com']

  /** A repository whose one commit holds `paths`, each a file with the same content (index entries, so any name works). */
  async function commitPaths(
    name: string,
    paths: string[],
  ): Promise<{ repo: string; head: string }> {
    const repo = join(dir, name)
    await mkdir(repo, { recursive: true })
    await gitIn(repo, undefined, 'init', '-q')
    await writeFile(join(repo, 'seed.txt'), 'seed')
    const blob = await gitIn(repo, undefined, 'hash-object', '-w', 'seed.txt')
    await gitIn(
      repo,
      paths.map((path) => `100644 ${blob}\t${path}\n`).join(''),
      'update-index',
      '--index-info',
    )
    const tree = await gitIn(repo, undefined, 'write-tree')
    return { repo, head: await gitIn(repo, undefined, ...AUTHOR, 'commit-tree', tree, '-m', name) }
  }

  /** The real git, except that the steps `fails` picks exit 1 (what a full disk does to a write). */
  const failing = (fails: (args: readonly string[]) => boolean) =>
    ({
      async run(
        file: string,
        args: readonly string[],
        options: Parameters<typeof nodeProcesses.run>[2],
      ) {
        const ran = await nodeProcesses.run(file, args, options)
        return fails(args) ? { ...ran, exit: { code: 1, signal: null } } : ran
      },
    }) as typeof nodeProcesses
  const indexWrite = (args: readonly string[]) => args.includes('read-tree') && !args.includes('-n')
  const checkoutIndex = (args: readonly string[]) => args.includes('checkout-index')

  /** The bytes before a path in the checkout folder: the folder, then a slash. */
  const lead = (temp: string): number =>
    Buffer.byteLength(join(temp, WORKSPACE_FOLDER, 'run-XXXXXX', 'tree')) + 1

  it('a failing index write on a tree with ordinary names is checkout-failed, a name git reserves is unreadable-tree', async () => {
    const { repo, head } = await commitPaths('index-write', ['a.txt', 'dir/b.txt'])
    const temp = join(dir, 'index-write-temp')
    const full = await nodeWorkspace(failing(indexWrite), env, temp).checkout(
      join(repo, '.git'),
      head,
    )
    assert.ok(!full.ok && full.failure.kind === 'checkout-failed', JSON.stringify(full))
    assert.equal(full.failure.detail, 'git read-tree exited with code 1')

    for (const name of ['GIT~1', '.Git']) {
      const sub = await gitIn(
        repo,
        `100644 blob ${await gitIn(repo, undefined, 'hash-object', 'seed.txt')}\tx\n`,
        'mktree',
      )
      const top = await gitIn(repo, `040000 tree ${sub}\t${name}\n`, 'mktree')
      const commit = await gitIn(repo, undefined, ...AUTHOR, 'commit-tree', top, '-m', name)
      const refused = await nodeWorkspace(nodeProcesses, env, temp).checkout(
        join(repo, '.git'),
        commit,
      )
      assert.ok(
        !refused.ok && refused.failure.kind === 'unreadable-tree',
        `${name}: ${JSON.stringify(refused)}`,
      )
      assert.match(refused.failure.detail, /^git read-tree exited with code \d+$/)
    }
  })

  it('a path that reaches the platform limit with the checkout folder in front is unreadable-tree, one byte less is not', async () => {
    const temp = join(dir, 'abs-temp')
    const room = refusedAt - lead(temp)
    const over = await commitPaths('abs-over', [pathOf(room), 'ok.txt'])
    const refused = await nodeWorkspace(failing(checkoutIndex), env, temp).checkout(
      join(over.repo, '.git'),
      over.head,
    )
    assert.ok(!refused.ok && refused.failure.kind === 'unreadable-tree', JSON.stringify(refused))

    const under = await commitPaths('abs-under', [pathOf(room - 1), 'ok.txt'])
    const other = await nodeWorkspace(failing(checkoutIndex), env, temp).checkout(
      join(under.repo, '.git'),
      under.head,
    )
    assert.ok(!other.ok && other.failure.kind === 'checkout-failed', JSON.stringify(other))
    const real = await nodeWorkspace(nodeProcesses, env, temp).checkout(
      join(under.repo, '.git'),
      under.head,
    )
    assert.ok(real.ok, JSON.stringify(real))
    if (real.ok) await nodeWorkspace(nodeProcesses, env, temp).dispose(real.value.root)
  })

  it('measures the checkout folder with its links resolved, as the temp folder is reached through one', async () => {
    const real = join(dir, 'real-parent-' + 'r'.repeat(40))
    const link = join(dir, 'ln')
    await mkdir(real, { recursive: true })
    await symlink(real, link)
    const resolvedLead = lead(real)
    assert.ok(resolvedLead > lead(link), 'the link is shorter than what it points to')
    const refused = await commitPaths('link-over', [pathOf(refusedAt - resolvedLead), 'ok.txt'])
    const over = await nodeWorkspace(failing(checkoutIndex), env, link).checkout(
      join(refused.repo, '.git'),
      refused.head,
    )
    assert.ok(!over.ok && over.failure.kind === 'unreadable-tree', JSON.stringify(over))

    const fine = await commitPaths('link-under', [pathOf(refusedAt - 1 - resolvedLead), 'ok.txt'])
    const under = await nodeWorkspace(failing(checkoutIndex), env, link).checkout(
      join(fine.repo, '.git'),
      fine.head,
    )
    assert.ok(!under.ok && under.failure.kind === 'checkout-failed', JSON.stringify(under))
    const ws = nodeWorkspace(nodeProcesses, env, link)
    const real2 = await ws.checkout(join(fine.repo, '.git'), fine.head)
    assert.ok(real2.ok, JSON.stringify(real2))
    if (real2.ok) await ws.dispose(real2.value.root)
  })

  it('a read-tree that fails twice is checkout-failed when no file can be created in the run folder', async () => {
    const { repo, head } = await commitPaths('no-files', ['a.txt', 'b.txt'])
    const temp = join(dir, 'no-files-temp')
    const readTreeFails = (args: readonly string[]) => args.includes('read-tree')
    const withFilesBlocked = (block: boolean) =>
      ({
        async run(
          file: string,
          args: readonly string[],
          options: Parameters<typeof nodeProcesses.run>[2],
        ) {
          const ran = await nodeProcesses.run(file, args, options)
          if (!readTreeFails(args)) return ran
          // no file can be made once the dry run has failed: the probe's name is already taken
          if (block && args.includes('-n')) {
            await writeFile(join(dirname(options.cwd as string), PROBE_FILE), '')
          }
          return { ...ran, exit: { code: 128, signal: null } }
        },
      }) as typeof nodeProcesses
    const names = await nodeWorkspace(withFilesBlocked(false), env, temp).checkout(
      join(repo, '.git'),
      head,
    )
    assert.ok(!names.ok && names.failure.kind === 'unreadable-tree', JSON.stringify(names))
    const machine = await nodeWorkspace(withFilesBlocked(true), env, temp).checkout(
      join(repo, '.git'),
      head,
    )
    assert.ok(!machine.ok && machine.failure.kind === 'checkout-failed', JSON.stringify(machine))
    assert.deepEqual(await readdir(join(temp, WORKSPACE_FOLDER)), [])
  })

  it('finds a 256-byte name in a tree whose path list is over 1 MiB', async () => {
    const many = Array.from(
      { length: 25_000 },
      (_, i) =>
        `src/a-longer-module-folder-name-${String(i).padStart(5, '0')}/a-source-file-name.ts`,
    )
    assert.ok(many.join('\0').length > 1024 * 1024)
    const { repo, head } = await commitPaths('big-list', [...many, 'a'.repeat(256)])
    const r = await nodeWorkspace(failing(checkoutIndex), env, join(dir, 'big-list-temp')).checkout(
      join(repo, '.git'),
      head,
    )
    assert.ok(!r.ok && r.failure.kind === 'unreadable-tree', JSON.stringify(r))
  })

  it('finds a 256-byte name that starts with spaces', async () => {
    const { repo, head } = await commitPaths('lead-space', ['      ' + 'a'.repeat(250), 'ok.txt'])
    const r = await nodeWorkspace(
      failing(checkoutIndex),
      env,
      join(dir, 'lead-space-temp'),
    ).checkout(join(repo, '.git'), head)
    assert.ok(!r.ok && r.failure.kind === 'unreadable-tree', JSON.stringify(r))
  })
})

describe('workspace: checkout safety', () => {
  it('shows every file to the review (a .gitattributes export-ignore hides nothing), runs no filter or hook, and fetches no submodule', async () => {
    const repo = join(dir, 'attrs')
    const marks = join(dir, 'attrs-marks')
    await mkdir(marks, { recursive: true })
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q', '-b', 'main')
    await git(repo, 'config', 'user.email', 'a@example.invalid')
    await git(repo, 'config', 'user.name', 'a')
    await git(repo, 'config', 'commit.gpgsign', 'false')
    // the clone's own configuration names a filter and a hooks folder that would touch markers
    await git(repo, 'config', 'filter.lfs.smudge', `touch ${marks}/smudge; cat`)
    await git(repo, 'config', 'filter.lfs.clean', 'cat')
    await git(repo, 'config', 'filter.lfs.required', 'true')
    await git(repo, 'config', 'core.hooksPath', join(dir, 'attrs-hooks'))
    await mkdir(join(dir, 'attrs-hooks'))
    await writeFile(join(dir, 'attrs-hooks', 'post-checkout'), `#!/bin/sh\ntouch ${marks}/hook\n`, {
      mode: 0o755,
    })
    await writeFile(join(repo, '.gitattributes'), 'hidden.txt export-ignore\n*.bin filter=lfs\n')
    await writeFile(join(repo, 'hidden.txt'), 'review me\n')
    await writeFile(join(repo, 'big.bin'), 'payload\n')
    await git(repo, 'add', '-A')
    await git(repo, 'update-index', '--add', '--cacheinfo', `160000,${'d'.repeat(40)},vendor/sub`)
    await git(repo, 'commit', '-q', '-m', 'pr')
    const head = await git(repo, 'rev-parse', 'HEAD')

    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const r = await ws.checkout(join(repo, '.git'), head)
    assert.ok(r.ok)
    if (!r.ok) return
    const paths = (await ws.list(r.value.root)).map((e) => e.path)
    assert.ok(paths.includes('hidden.txt'), 'export-ignore must not hide a file')
    assert.ok(paths.includes('big.bin'))
    assert.deepEqual(await readdir(marks), [], 'no filter and no hook ran')
    assert.equal(await readFile(join(r.value.root, 'big.bin'), 'utf8'), 'payload\n')
    assert.deepEqual(
      paths.filter((p) => p.startsWith('vendor/sub/')),
      [],
    )
    await ws.dispose(r.value.root)
  })

  it('never reads the clone own configuration: a smudge filter set there and routed to by .gitattributes does not run', async () => {
    const repo = join(dir, 'smudge')
    const marks = join(dir, 'smudge-marks')
    await mkdir(marks, { recursive: true })
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q', '-b', 'main')
    await git(repo, 'config', 'user.email', 'a@example.invalid')
    await git(repo, 'config', 'user.name', 'a')
    await git(repo, 'config', 'commit.gpgsign', 'false')
    await writeFile(join(repo, '.gitattributes'), '* filter=crypt\n')
    await writeFile(join(repo, 'secret.txt'), 'ciphertext\n')
    await git(repo, 'add', '-A')
    await git(repo, 'commit', '-q', '-m', 'pr')
    const head = await git(repo, 'rev-parse', 'HEAD')
    // set after the commit, so only the checkout could run them
    await git(repo, 'config', 'filter.crypt.smudge', `touch ${marks}/smudge; echo DECRYPTED`)
    await git(repo, 'config', 'filter.crypt.process', `touch ${marks}/process`)
    await git(repo, 'config', 'filter.crypt.required', 'true')
    await git(repo, 'config', 'core.fsmonitor', `touch ${marks}/fsmonitor`)

    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const r = await ws.checkout(join(repo, '.git'), head)
    assert.ok(r.ok, JSON.stringify(r))
    if (!r.ok) return
    assert.deepEqual(await readdir(marks), [], 'no filter or monitor ran')
    assert.equal(await readFile(join(r.value.root, 'secret.txt'), 'utf8'), 'ciphertext\n')
    assert.equal(await readFile(join(r.value.root, '.gitattributes'), 'utf8'), '* filter=crypt\n')
    await ws.dispose(r.value.root)
  })

  it('checks out from a bare clone and from a linked worktree too', async () => {
    const fixture = await hostileRepo(join(dir, 'shapes'))
    const bare = join(dir, 'shapes', 'bare.git')
    await git(dir, 'clone', '-q', '--bare', fixture.repo, bare)
    const linked = join(dir, 'shapes', 'linked')
    await git(fixture.repo, 'worktree', 'add', '-q', '--detach', linked, fixture.head)
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    for (const source of [bare, join(fixture.repo, '.git', 'worktrees', 'linked')]) {
      const r = await ws.checkout(source, fixture.head)
      assert.ok(r.ok, `${source}: ${JSON.stringify(r)}`)
      if (!r.ok) continue
      assert.ok((await ws.list(r.value.root)).some((e) => e.path === 'src/app.js'))
      await ws.dispose(r.value.root)
    }
  })

  it('checks out from a clone whose path holds a colon', async () => {
    const fixture = await hostileRepo(join(dir, 'colon'))
    const clone = join(dir, 'colon', 'src:clone')
    await git(dir, 'clone', '-q', fixture.repo, clone)
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const r = await ws.checkout(join(clone, '.git'), fixture.head)
    assert.ok(r.ok, JSON.stringify(r))
    if (!r.ok) return
    assert.ok((await ws.list(r.value.root)).some((e) => e.path === 'src/app.js'))
    await ws.dispose(r.value.root)
  })

  it('does not follow a link in the checkout when listing it', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const fixture = await hostileRepo(join(dir, 'links'))
    const r = await ws.checkout(join(fixture.repo, '.git'), fixture.head)
    assert.ok(r.ok)
    if (!r.ok) return
    await symlink('/', join(r.value.root, 'rootlink'))
    const entries = await ws.list(r.value.root)
    assert.deepEqual(
      entries.find((e) => e.path === 'rootlink'),
      { path: 'rootlink', kind: 'symlink', target: '/' },
    )
    assert.ok(!entries.some((e) => e.path.startsWith('rootlink/')))
    await assert.rejects(
      ws.apply(r.value.root, [{ type: 'remove', path: '../index', reason: 'x' }]),
    )
    await assert.rejects(
      ws.apply(r.value.root, [{ type: 'remove', path: 'src/app.js', reason: 'not a link' }]),
    )
    await ws.dispose(r.value.root)
  })
})

describe('workspace: what the kernel sees', () => {
  it('leaves no link at all after a chain of linked folders that lexically stays inside the tree', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const root = join(dir, 'chain')
    const names = Array.from({ length: 31 }, (_, i) => `d${i}`)
    await mkdir(join(root, ...names), { recursive: true })
    await symlink('../'.repeat(30).slice(0, -1), join(root, ...names, 'a'))
    await symlink(`${names.join('/')}/a/${'../'.repeat(20).slice(0, -1)}`, join(root, 'esc'))
    // the repro: the kernel lists the real file system root through `esc`
    assert.ok((await readdir(join(root, 'esc'))).some((n) => n === 'etc' || n === 'usr'))

    await ws.apply(root, planSanitize(await ws.list(root)))
    const after = await ws.list(root)
    assert.deepEqual(
      after.filter((e) => e.kind === 'symlink'),
      [],
    )
    assert.deepEqual(findViolations(after), [])
    await assert.rejects(readdir(join(root, 'esc')))
    assert.deepEqual(await ws.kernelHits(root), [])
  })

  it('renames a name the file system folds onto an instruction name, and finds one that was missed', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const root = join(dir, 'folded')
    await mkdir(join(root, 'sub'), { recursive: true })
    await writeFile(join(root, 'AGENTſ.md'), 'x')
    await writeFile(join(root, 'sub', '.mcp.jſon'), 'x')
    const folds = await exists(join(root, 'AGENTS.md'))
    if (folds) assert.deepEqual((await ws.kernelHits(root)).sort(), ['AGENTS.md', 'sub/.mcp.json'])

    await ws.apply(root, planSanitize(await ws.list(root)))
    assert.deepEqual(findViolations(await ws.list(root)), [])
    assert.deepEqual(await ws.kernelHits(root), [])
    assert.equal(await exists(join(root, 'AGENTS.md')), false)
    assert.equal(await readFile(join(root, 'prowlet-inert-AGENTſ.md'), 'utf8'), 'x')
  })
})

describe('workspace: dotenv and bunfig files', () => {
  it('renames case and look-alike spellings, leaves look-alike names alone, and finds one planted after sanitizing', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const root = join(dir, 'dotenv')
    const fullWidthE = String.fromCodePoint(0xff45)
    const longS = String.fromCodePoint(0x17f)
    await mkdir(join(root, 'a', 'b'), { recursive: true })
    const planted = [
      '.ENV',
      `.${fullWidthE}nv.production`,
      'BunFig.toml',
      '.bunfig.toml',
      '.env.development.local',
      'a/.env.test',
      `a/b/bunfig.toml`,
      `a/b/.env.${longS}taging`,
    ]
    for (const name of planted) await writeFile(join(root, name), `data ${name}`)
    for (const name of ['environment.ts', 'env.d.ts', '.envrc', 'a/environment.ts']) {
      await writeFile(join(root, name), 'keep')
    }

    const before = await ws.list(root)
    assert.equal(findViolations(before).length, planted.length)
    await ws.apply(root, planSanitize(before))
    const after = await ws.list(root)
    assert.deepEqual(findViolations(after), [])
    assert.deepEqual(await ws.kernelHits(root), [])
    for (const name of ['.env', '.env.development.local', 'bunfig.toml', '.bunfig.toml']) {
      assert.equal(await exists(join(root, name)), false, name)
    }
    assert.equal(await readFile(join(root, 'prowlet-inert-ENV'), 'utf8'), 'data .ENV')
    assert.equal(
      await readFile(join(root, 'a', 'prowlet-inert-env.test'), 'utf8'),
      'data a/.env.test',
    )
    for (const name of ['environment.ts', 'env.d.ts', '.envrc', 'a/environment.ts']) {
      assert.equal(await readFile(join(root, name), 'utf8'), 'keep', name)
    }

    // one planted after sanitizing is caught by the real file system check
    for (const name of ['.env', 'bunfig.toml', '.env.production', 'a/b/.env.local']) {
      await writeFile(join(root, name), 'late')
      assert.deepEqual(await ws.kernelHits(root), [name], name)
      await rm(join(root, name))
    }
  })
})

describe('workspace: the shared temp root', () => {
  async function refused(parent: string): Promise<string> {
    const ws = nodeWorkspace(nodeProcesses, env, parent)
    const r = await ws.checkout(dir, 'e'.repeat(40))
    assert.ok(!r.ok && r.failure.kind === 'checkout-failed', JSON.stringify(r))
    return r.ok ? '' : r.failure.detail
  }

  it('refuses a folder that is open to group or other, and a link in its place', async () => {
    const open = join(dir, 'root-open')
    await mkdir(join(open, WORKSPACE_FOLDER), { recursive: true })
    await chmod(join(open, WORKSPACE_FOLDER), 0o755)
    assert.match(await refused(open), /open to other users/)

    const linked = join(dir, 'root-linked')
    await mkdir(join(linked, 'elsewhere'), { recursive: true, mode: 0o700 })
    await symlink(join(linked, 'elsewhere'), join(linked, WORKSPACE_FOLDER))
    assert.match(await refused(linked), /symbolic link/)
    assert.deepEqual(await readdir(join(linked, 'elsewhere')), [])
  })

  it('accepts its own private folder on a second run', async () => {
    const parent = join(dir, 'root-again')
    const fixture = await hostileRepo(join(dir, 'root-again-repo'))
    const ws = nodeWorkspace(nodeProcesses, env, parent)
    for (let n = 0; n < 2; n++) {
      const r = await ws.checkout(join(fixture.repo, '.git'), fixture.head)
      assert.ok(r.ok, JSON.stringify(r))
      if (r.ok) await ws.dispose(r.value.root)
    }
  })
})

describe('workspace: ignore files', () => {
  it('renames .ignore and .rgignore at every depth (the content stays readable), so ripgrep hides nothing', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    const root = join(dir, 'ignores')
    await mkdir(join(root, 'a', 'b'), { recursive: true })
    await writeFile(join(root, '.ignore'), '*\n')
    await writeFile(join(root, 'a', '.rgignore'), 'secret\n')
    await writeFile(join(root, 'a', 'b', '.IGNORE'), 'x\n')
    await writeFile(join(root, 'a', 'b', 'notes.ignore'), 'keep\n')
    await writeFile(join(root, 'a', 'b', '.gitignore'), 'keep\n')
    await ws.apply(root, planSanitize(await ws.list(root)))
    const names = (await ws.list(root)).map((e) => e.path).sort()
    assert.deepEqual(names, [
      'a',
      'a/b',
      'a/b/.gitignore',
      'a/b/notes.ignore',
      'a/b/prowlet-inert-IGNORE',
      'a/prowlet-inert-rgignore',
      'prowlet-inert-ignore',
    ])
    assert.equal(await readFile(join(root, 'prowlet-inert-ignore'), 'utf8'), '*\n')
    assert.deepEqual(await ws.kernelHits(root), [])
  })
})

describe('workspace: failures are values', () => {
  it('never carries git’s stderr or an error message in a failure', async () => {
    const hostile = 'MODEL-TEXT https://evil.example @someone'
    const failing = {
      async run() {
        return {
          exit: { code: 128, signal: null },
          stdout: '',
          stderr: hostile,
          timedOut: false,
          aborted: false,
          killed: false,
          truncated: false,
        } as const
      },
    }
    const r = await nodeWorkspace(failing, env, join(dir, 'stderr-temp')).checkout(
      dir,
      'e'.repeat(40),
    )
    assert.ok(!r.ok)
    assert.equal(r.failure.detail, 'git rev-parse exited with code 128')
    const throwing = {
      async run(): Promise<never> {
        throw Object.assign(new Error(hostile), { code: 'ENOENT' })
      },
    }
    const t = await nodeWorkspace(throwing, env, join(dir, 'throw-temp')).checkout(
      dir,
      'e'.repeat(40),
    )
    assert.ok(!t.ok)
    assert.equal(t.failure.detail, 'the checkout failed (ENOENT)')
  })

  it('returns a typed failure, not an exception, when the temp root cannot be made', async () => {
    const blocker = join(dir, 'a-file')
    await writeFile(blocker, 'x')
    const ws = nodeWorkspace(nodeProcesses, env, blocker)
    const r = await ws.checkout(dir, 'e'.repeat(40))
    assert.ok(!r.ok && r.failure.kind === 'checkout-failed')
  })

  it('hands the abort signal to git, and an aborted git is a cancelled review with nothing left behind', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const processes = {
      async run(_file: string, _args: readonly string[], options: { signal?: AbortSignal }) {
        seen = options.signal
        return {
          exit: { code: null, signal: 'SIGTERM' },
          stdout: '',
          stderr: '',
          timedOut: false,
          aborted: true,
          killed: false,
          truncated: false,
        } as const
      },
    }
    const temp = join(dir, 'abort-temp')
    const ws = nodeWorkspace(processes, env, temp)
    const r = await ws.checkout(dir, 'e'.repeat(40), controller.signal)
    assert.equal(seen, controller.signal)
    assert.ok(!r.ok && r.failure.kind === 'aborted')
    assert.deepEqual(await readdir(join(temp, WORKSPACE_FOLDER)), [])
  })
})

describe('leftover run-* folders', () => {
  it('counts only run-* and check-* folders and sizes them; nothing there is 0; an unreadable folder is null', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { workspaceLeftovers, WORKSPACE_FOLDER } = await import('../../src/ports/workspace.js')
    const parent = await mkdtemp(join(tmpdir(), 'prowlet-left-'))
    try {
      assert.deepEqual(await workspaceLeftovers(parent), { count: 0, bytes: 0 })
      const base = join(parent, WORKSPACE_FOLDER)
      await mkdir(join(base, 'run-a'), { recursive: true })
      await mkdir(join(base, 'run-b'))
      await mkdir(join(base, 'check-c'))
      await mkdir(join(base, 'other'))
      await writeFile(join(base, 'run-a', 'f'), 'x'.repeat(10_000))
      await writeFile(join(base, 'other', 'f'), 'x'.repeat(10_000))
      const found = await workspaceLeftovers(parent)
      assert.equal(found?.count, 3)
      assert.ok((found?.bytes ?? 0) >= 10_000 && (found?.bytes ?? 0) < 40_000)
      await writeFile(join(parent, 'afile'), '')
      assert.equal(await workspaceLeftovers(join(parent, 'afile')), null)
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })
})

describe('workspace: treePaths', () => {
  it('lists every path of the commit, including twins a case-insensitive disk would merge, and links', async () => {
    const repo = join(dir, 'tree-paths')
    await mkdir(repo, { recursive: true })
    const id = ['-c', 'user.name=p', '-c', 'user.email=p@example.invalid']
    // macOS git would otherwise turn the NFD spelling into the NFC one on the way in
    const plain = ['-c', 'core.precomposeunicode=false']
    await git(repo, 'init', '-q')
    await writeFile(join(repo, 'one'), 'one\n')
    await writeFile(join(repo, 'two'), 'two\n')
    await mkdir(join(repo, 'src'))
    await writeFile(join(repo, 'src', 'a.ts'), 'a\n')
    await symlink('src/a.ts', join(repo, 'link'))
    await git(repo, 'add', '-A')
    const one = await git(repo, 'rev-parse', ':one')
    const two = await git(repo, 'rev-parse', ':two')
    for (const [blob, path] of [
      [one, 'Dir/x.ts'],
      [two, 'dir/x.ts'],
      [one, `caf${String.fromCharCode(0xe9)}.ts`],
      [two, `cafe${String.fromCharCode(0x301)}.ts`],
    ] as const) {
      await git(repo, ...plain, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`)
    }
    await git(repo, ...id, 'commit', '-q', '-m', 'twins')
    const head = await git(repo, 'rev-parse', 'HEAD')

    const ws = nodeWorkspace(nodeProcesses, env, dir)
    // a partial checkout: a volume that ignores case cannot hold the twins themselves
    const checkout = await ws.checkout(join(repo, '.git'), head, undefined, {
      only: ['one', 'link'],
    })
    assert.ok(checkout.ok)
    if (!checkout.ok) return
    const paths = await ws.treePaths(checkout.value.root)
    assert.deepEqual(
      [...paths].sort(),
      [
        'Dir/x.ts',
        'dir/x.ts',
        `caf${String.fromCharCode(0xe9)}.ts`,
        `cafe${String.fromCharCode(0x301)}.ts`,
        'link',
        'one',
        'src/a.ts',
        'two',
      ].sort(),
    )
    await ws.dispose(checkout.value.root)
  })

  it('refuses a folder it did not make, as dispose does', async () => {
    const ws = nodeWorkspace(nodeProcesses, env, dir)
    await assert.rejects(ws.treePaths(join(dir, 'precious', 'tree')), /not a folder/)
    await assert.rejects(ws.treePaths(join(dir, WORKSPACE_FOLDER, 'other', 'tree')), /not a folder/)
  })

  it('rejects when git does not finish: cut off, timed out, aborted or a failing exit', async () => {
    const repo = join(dir, 'tree-paths-fail')
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '-q')
    await writeFile(join(repo, 'one'), 'one\n')
    await git(repo, 'add', '-A')
    await git(
      repo,
      '-c',
      'user.name=p',
      '-c',
      'user.email=p@example.invalid',
      'commit',
      '-q',
      '-m',
      'x',
    )
    const head = await git(repo, 'rev-parse', 'HEAD')
    const checkout = await nodeWorkspace(nodeProcesses, env, dir).checkout(join(repo, '.git'), head)
    assert.ok(checkout.ok)
    if (!checkout.ok) return
    const fine: Ran = {
      exit: { code: 0, signal: null },
      stdout: 'one\0',
      stderr: '',
      timedOut: false,
      aborted: false,
      killed: false,
      truncated: false,
    }
    const variants: Array<Partial<Ran>> = [
      { truncated: true },
      { timedOut: true },
      { aborted: true },
      { exit: { code: 128, signal: null } },
    ]
    for (const variant of variants) {
      const ws = nodeWorkspace({ run: async () => ({ ...fine, ...variant }) }, env, dir)
      await assert.rejects(
        ws.treePaths(checkout.value.root),
        /did not finish/,
        JSON.stringify(variant),
      )
    }
    assert.deepEqual(
      await nodeWorkspace({ run: async () => fine }, env, dir).treePaths(checkout.value.root),
      ['one'],
    )
    await nodeWorkspace(nodeProcesses, env, dir).dispose(checkout.value.root)
  })
})

describe('workspace: readText', () => {
  const ws = nodeWorkspace(nodeProcesses, env, dir)

  it('reads a regular file up to the limit and nothing else', async () => {
    const root = join(dir, 'text')
    await mkdir(join(root, 'folder'), { recursive: true })
    await writeFile(join(root, 'a.md'), 'hello\n')
    await writeFile(join(root, 'edge.md'), 'abcd')
    await writeFile(join(root, 'long.md'), 'abcde')
    await symlink('a.md', join(root, 'link.md'))
    assert.equal(await ws.readText?.(root, 'a.md', 100), 'hello\n')
    assert.equal(await ws.readText?.(root, 'edge.md', 4), 'abcd')
    assert.equal(await ws.readText?.(root, 'long.md', 4), null)
    assert.equal(await ws.readText?.(root, 'link.md', 100), null)
    assert.equal(await ws.readText?.(root, 'folder', 100), null)
    assert.equal(await ws.readText?.(root, 'missing.md', 100), null)
    assert.equal(await ws.readText?.(root, '../outside.md', 100), null)
  })
})

describe('workspace: fileFacts', () => {
  const ws = nodeWorkspace(nodeProcesses, env, dir)
  const none = { regular: false, executable: false, hasNul: false }

  it('reports a NUL byte in the first 8,000 bytes and an execute bit, and nothing else', async () => {
    const root = join(dir, 'facts')
    await mkdir(join(root, 'sub'), { recursive: true })
    await writeFile(join(root, 'text.js'), 'const a = 1\n')
    await writeFile(join(root, 'sub', 'lib.so'), Buffer.from([0x7f, 0x45, 0x00, 0x01]))
    await writeFile(join(root, 'tool'), Buffer.from([0x4d, 0x5a, 0x00]))
    await chmod(join(root, 'tool'), 0o755)
    await writeFile(join(root, 'empty'), '')
    assert.deepEqual(await ws.fileFacts(root, 'text.js'), {
      regular: true,
      executable: false,
      hasNul: false,
    })
    assert.deepEqual(await ws.fileFacts(root, 'sub/lib.so'), {
      regular: true,
      executable: false,
      hasNul: true,
    })
    assert.deepEqual(await ws.fileFacts(root, 'tool'), {
      regular: true,
      executable: true,
      hasNul: true,
    })
    assert.deepEqual(await ws.fileFacts(root, 'empty'), {
      regular: true,
      executable: false,
      hasNul: false,
    })
  })

  it('looks only at the first 8,000 bytes', async () => {
    const root = join(dir, 'facts-limit')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'late'), Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0])]))
    await writeFile(join(root, 'edge'), Buffer.concat([Buffer.alloc(7999, 0x61), Buffer.from([0])]))
    assert.equal((await ws.fileFacts(root, 'late')).hasNul, false)
    assert.equal((await ws.fileFacts(root, 'edge')).hasNul, true)
  })

  it('answers not a regular file for a link, a folder and a missing path', async () => {
    const root = join(dir, 'facts-kinds')
    await mkdir(join(root, 'folder'), { recursive: true })
    await writeFile(join(root, 'real'), Buffer.from([0]))
    await symlink('real', join(root, 'link'))
    assert.deepEqual(await ws.fileFacts(root, 'link'), none)
    assert.deepEqual(await ws.fileFacts(root, 'folder'), none)
    assert.deepEqual(await ws.fileFacts(root, 'missing'), none)
  })

  it('throws for a path outside the tree', async () => {
    const root = join(dir, 'facts-kinds')
    await assert.rejects(ws.fileFacts(root, '../facts/text.js'), /leaves the tree/)
  })
})

/** A repository with one commit whose tree `mktree` made from the given lines, so any name can be in it. */
async function treeCommit(
  name: string,
  lines: (blob: string, subtree: (entries: string) => Promise<string>) => Promise<string>,
): Promise<{ repo: string; head: string }> {
  const repo = join(dir, name)
  await mkdir(repo, { recursive: true })
  await git(repo, 'init', '-q')
  await writeFile(join(repo, 'seed.txt'), 'x'.repeat(1000))
  const blob = await git(repo, 'hash-object', '-w', 'seed.txt')
  const make = async (input: string): Promise<string> => {
    const ran = await nodeProcesses.run('git', ['mktree'], {
      cwd: repo,
      env,
      timeoutMs: 30_000,
      stdin: input,
    })
    assert.equal(ran.exit.code, 0, ran.stderr)
    return ran.stdout.trim()
  }
  const tree = await make(await lines(blob, make))
  const head = await git(
    repo,
    '-c',
    'user.name=p',
    '-c',
    'user.email=p@example.invalid',
    'commit-tree',
    tree,
    '-m',
    name,
  )
  return { repo, head }
}
const file = (blob: string, name: string): string => `100644 blob ${blob}\t${name}\n`
const folder = (tree: string, name: string): string => `040000 tree ${tree}\t${name}\n`

/** Whether the temporary folder's volume takes `a` and `A` for one name, as macOS does unless set up otherwise. */
async function ignoresCase(): Promise<boolean> {
  await writeFile(join(dir, 'case-probe'), '')
  return exists(join(dir, 'CASE-PROBE'))
}

const kindOf = (result: { ok: boolean; failure?: { kind: string } }): string =>
  result.ok ? 'ok' : (result.failure?.kind ?? '')

describe('workspace: names one volume cannot hold side by side', () => {
  const cases: [string, Parameters<typeof treeCommit>[1]][] = [
    ['two files by case', async (b) => file(b, 'A.ts') + file(b, 'a.ts')],
    [
      'one name in two folders that differ by case',
      async (b, make) =>
        folder(await make(file(b, 'x')), 'Dir') + folder(await make(file(b, 'x')), 'dir'),
    ],
    [
      'a file against a folder',
      async (b, make) => folder(await make(file(b, 'guide.md')), 'Docs') + file(b, 'docs'),
    ],
    [
      'a folder against a file',
      async (b, make) => file(b, 'Docs') + folder(await make(file(b, 'guide.md')), 'docs'),
    ],
    [
      'two Unicode forms',
      async (b) =>
        file(b, `caf${String.fromCharCode(0xe9)}`) + file(b, `cafe${String.fromCharCode(0x301)}`),
    ],
  ]
  for (const [label, lines] of cases) {
    it(`${label}: the checkout ends as an unreadable tree`, async (t) => {
      if (!(await ignoresCase())) return t.skip('this volume keeps the two names apart')
      const { repo, head } = await treeCommit(`twins-${label.replaceAll(' ', '-')}`, lines)
      const temp = join(dir, `temp-${label.replaceAll(' ', '-')}`)
      const result = await nodeWorkspace(nodeProcesses, env, temp).checkout(
        join(repo, '.git'),
        head,
      )
      assert.equal(kindOf(result), 'unreadable-tree', JSON.stringify(result))
      assert.deepEqual(await readdir(join(temp, WORKSPACE_FOLDER)), [])
    })
  }

  for (const [label, one, other] of [
    ['case', 'Docs', 'docs'],
    ['Unicode form', `caf${String.fromCharCode(0xe9)}`, `cafe${String.fromCharCode(0x301)}`],
  ] as const) {
    it(`two folders that differ by ${label} and lose no file are read`, async () => {
      const { repo, head } = await treeCommit(
        `drift-${label.replaceAll(' ', '-')}`,
        async (b, make) =>
          folder(await make(file(b, 'a.md')), one) + folder(await make(file(b, 'b.md')), other),
      )
      const ws = nodeWorkspace(nodeProcesses, env, join(dir, `temp-drift-${label.length}`))
      const result = await ws.checkout(join(repo, '.git'), head)
      assert.ok(result.ok, JSON.stringify(result))
      for (const path of [`${one}/a.md`, `${other}/b.md`]) {
        assert.equal((await readFile(join(result.value.root, path), 'utf8')).length, 1000)
      }
      await ws.dispose(result.value.root)
    })
  }

  it('a name that is not UTF-8 ends as an unreadable tree', async () => {
    const { repo, head } = await treeCommit('not-utf8', async (b) => file(b, '"b\\377f"'))
    const ws = nodeWorkspace(nodeProcesses, env, join(dir, 'temp-not-utf8'))
    assert.equal(kindOf(await ws.checkout(join(repo, '.git'), head)), 'unreadable-tree')
  })

  for (const [label, code] of [
    ['an unassigned character', 0x378],
    ['a noncharacter', 0xffff],
  ] as const) {
    it(`a name with ${label} the volume refuses ends as an unreadable tree`, async (t) => {
      if (process.platform !== 'darwin') return t.skip('only macOS refuses it')
      const { repo, head } = await treeCommit(`refused-${code}`, async (b) =>
        file(b, `x${String.fromCharCode(code)}`),
      )
      const ws = nodeWorkspace(nodeProcesses, env, join(dir, `temp-refused-${code}`))
      assert.equal(kindOf(await ws.checkout(join(repo, '.git'), head)), 'unreadable-tree')
    })
  }

  it('root names that begin with two dots are inside the tree', async () => {
    const { repo, head } = await treeCommit(
      'two-dots',
      async (b, make) =>
        file(b, '..x') +
        `120000 blob ${b.slice(0, 40)}\t..l\n` +
        folder(await make(file(b, '.env')), '..d'),
    )
    const ws = nodeWorkspace(nodeProcesses, env, join(dir, 'temp-two-dots'))
    const result = await ws.checkout(join(repo, '.git'), head)
    assert.ok(result.ok, JSON.stringify(result))
    const { root } = result.value
    await ws.apply(root, planSanitize(await ws.list(root)))
    assert.deepEqual(findViolations(await ws.list(root)), [])
    assert.equal((await ws.fileFacts(root, '..x')).regular, true)
    await ws.dispose(root)
  })
})

describe('workspace: a tree too large to check out', () => {
  const thirty = async () =>
    treeCommit('thirty', async (b) =>
      Array.from({ length: 30 }, (_, n) => file(b, `f${n}`)).join(''),
    )
  /** git, noting each command it is asked for. */
  const noting = (seen: string[]) => ({
    run: (...args: Parameters<typeof nodeProcesses.run>) => {
      seen.push(args[1].includes('checkout-index') ? 'write' : 'other')
      return nodeProcesses.run(...args)
    },
  })

  for (const [label, limits] of [
    ['bytes', { maxBytes: 29_999, maxFiles: 100 }],
    ['files', { maxBytes: 1_000_000, maxFiles: 29 }],
  ] as const) {
    it(`thirty names of one blob past the limit in ${label} write no file`, async () => {
      const { repo, head } = await thirty()
      const temp = join(dir, `temp-large-${label}`)
      const seen: string[] = []
      const ws = nodeWorkspace({ ...nodeProcesses, ...noting(seen) }, env, temp, limits)
      const result = await ws.checkout(join(repo, '.git'), head)
      assert.equal(kindOf(result), 'files-too-large', JSON.stringify(result))
      assert.equal(seen.includes('write'), false)
      assert.deepEqual(await readdir(join(temp, WORKSPACE_FOLDER)), [])
    })
  }

  it('a size listing too long to read whole is a tree too large', async () => {
    const { repo, head } = await thirty()
    const cut = {
      ...nodeProcesses,
      run: async (...args: Parameters<typeof nodeProcesses.run>) => {
        const ran = await nodeProcesses.run(...args)
        return args[1].includes('ls-tree') && args[1].includes('-l')
          ? { ...ran, truncated: true }
          : ran
      },
    }
    const ws = nodeWorkspace(cut, env, join(dir, 'temp-large-cut'))
    assert.equal(kindOf(await ws.checkout(join(repo, '.git'), head)), 'files-too-large')
  })

  it('a partial checkout counts only its own files', async () => {
    const { repo, head } = await thirty()
    const ws = nodeWorkspace(nodeProcesses, env, join(dir, 'temp-large-only'), {
      maxBytes: 2_000,
      maxFiles: 2,
    })
    const result = await ws.checkout(join(repo, '.git'), head, undefined, { only: ['f1', 'f2'] })
    assert.ok(result.ok, JSON.stringify(result))
    await ws.dispose(result.value.root)
  })
})

describe('workspace: a name macOS cannot store', () => {
  const unicodeOnly =
    process.platform !== 'darwin' && 'only a volume that wants valid Unicode refuses'

  /** A commit whose one file has exactly these bytes as its name, made without writing the file. */
  const commitNamed = async (label: string, name: Buffer): Promise<[string, string]> => {
    const repo = join(dir, label)
    await mkdir(repo, { recursive: true })
    await git(repo, 'init', '--quiet')
    await writeFile(join(repo, 'seed.txt'), 'seed\n')
    const blob = (await git(repo, 'hash-object', '-w', 'seed.txt')).trim()
    // a tree object written from a file: a process's input is text, and these bytes are not
    const raw = [Buffer.from('100644 '), name, Buffer.from([0]), Buffer.from(blob, 'hex')]
    await writeFile(join(repo, 'tree.bin'), Buffer.concat(raw))
    const tree = (await git(repo, 'hash-object', '-t', 'tree', '-w', 'tree.bin')).trim()
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
    return [repo, (await git(repo, ...who, 'commit-tree', tree, '-m', label)).trim()]
  }

  for (const [label, name] of [
    ['not-utf8', Buffer.from([0x62, 0xff, 0x2e, 0x74, 0x78, 0x74])],
    ['unknown-code-point', Buffer.from('u\u{0378}.txt')],
  ] as const) {
    it(`a file name that is ${label} is unreadable-tree`, { skip: unicodeOnly }, async () => {
      const [repo, commit] = await commitNamed(label, name)
      const refused = await nodeWorkspace(nodeProcesses, env, join(dir, `${label}-temp`)).checkout(
        join(repo, '.git'),
        commit,
      )
      assert.ok(!refused.ok && refused.failure.kind === 'unreadable-tree', JSON.stringify(refused))
    })
  }

  it('a failed write of a tree whose names it can store stays checkout-failed', async () => {
    const [repo, commit] = await commitNamed('ordinary', Buffer.from('caf\u{e9}-\u{fffd}.txt'))
    const full: ProcessPort = {
      run: (file, args, options) =>
        args.includes('checkout-index')
          ? Promise.resolve({
              exit: { code: 128, signal: null },
              stdout: '',
              stderr: 'fatal: no space left',
              timedOut: false,
              aborted: false,
              killed: false,
              truncated: false,
            })
          : nodeProcesses.run(file, args, options),
    }
    const failed = await nodeWorkspace(full, env, join(dir, 'ordinary-temp')).checkout(
      join(repo, '.git'),
      commit,
    )
    assert.ok(!failed.ok && failed.failure.kind === 'checkout-failed', JSON.stringify(failed))
  })
})
