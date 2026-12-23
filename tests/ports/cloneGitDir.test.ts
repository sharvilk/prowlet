// Every git call PRowlet makes on one of its clones names the clone's git directory (`--git-dir`), so git never
// searches the folders above it for a repository. Two checks: a recorder over the real flows (prepare, diff,
// changed files, release and its tidy, checkout) that fails on any call made without it, and real git on a
// damaged clone folder inside another repository, which must never be touched.

import assert from 'node:assert/strict'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import type { ProcessPort } from '../../src/core/ports.js'
import { settled } from '../../src/ports/cloneUse.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { createRepoAccess } from '../../src/ports/repoAccess.js'
import type { RepoAccess } from '../../src/ports/repoAccess.js'
import { nodeWorkspace } from '../../src/ports/workspace.js'
import { git, scratch } from '../hostileFixture.js'

let dir = ''
before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

type Call = {
  args: readonly string[]
  env: Readonly<Record<string, string | undefined>> | undefined
}

/** Real git, every call recorded. */
function recording(): { processes: ProcessPort; calls: Call[] } {
  const calls: Call[] = []
  const processes: ProcessPort = {
    async run(file, args, options) {
      if (file === 'git') calls.push({ args, env: options?.env })
      return nodeProcesses.run(file, args, options)
    },
  }
  return { processes, calls }
}

/** The git subcommand of a call: the first word after the leading `-c name=value` pairs and global options. */
export function subcommandOf(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') i += 1
    else if (!arg.startsWith('-')) return arg
  }
  return undefined
}

/**
 * Why a call is not allowed, or null. A call names the git directory in its arguments or in `GIT_DIR`; the two
 * that name their own target (`clone` makes a folder, `init` makes one) need neither. `-C` is never allowed: it
 * makes git look in the folders above for a repository when the one named exists but is not a repository.
 */
export function problemWith(call: Call): string | null {
  if (call.args.includes('-C')) return 'uses -C'
  const sub = subcommandOf(call.args)
  if (sub === 'clone' || sub === 'init') return null
  const named =
    call.args.some((a) => a === '--git-dir' || a.startsWith('--git-dir=')) ||
    (call.env?.['GIT_DIR'] ?? '') !== ''
  return named ? null : `${sub ?? '?'} does not name a git directory`
}

describe('the detector', () => {
  it('flags a call made the old way and accepts the new ones', () => {
    const env = {}
    assert.match(problemWith({ args: ['-C', '/clone', 'fetch'], env }) ?? '', /uses -C/)
    assert.match(
      problemWith({ args: ['-c', 'core.x=1', 'diff', '--', '/clone'], env }) ?? '',
      /diff does not name/,
    )
    assert.equal(problemWith({ args: ['--git-dir', '/clone', 'diff'], env }), null)
    assert.equal(problemWith({ args: ['--git-dir=/clone', 'diff'], env }), null)
    assert.equal(problemWith({ args: ['read-tree', 'x'], env: { GIT_DIR: '/scratch/.git' } }), null)
    assert.equal(problemWith({ args: ['-c', 'a=b', 'clone', '--bare', '--', 'u', 't'], env }), null)
    assert.equal(problemWith({ args: ['init', '--quiet', '/scratch'], env }), null)
  })
})

/** A repository, its default branch with one commit. */
async function repoWith(path: string, file: string, text: string): Promise<string> {
  await mkdir(path, { recursive: true })
  await git(path, 'init', '--quiet', '--initial-branch=main')
  await git(path, 'config', 'user.email', 'a@example.com')
  await git(path, 'config', 'user.name', 'a')
  await writeFile(join(path, file), text)
  await git(path, 'add', '.')
  await git(path, 'commit', '--quiet', '-m', 'one')
  return git(path, 'rev-parse', 'HEAD')
}

type World = {
  root: string
  origin: string
  clonesDir: string
  base: string
  head: string
  access(processes?: ProcessPort): RepoAccess
  pull: Parameters<RepoAccess['prepare']>[0]
}

let worlds = 0
async function world(): Promise<World> {
  const root = join(dir, `world-${(worlds += 1)}`)
  const origin = join(root, 'origin')
  const base = await repoWith(origin, 'app.txt', 'one\n')
  await git(origin, 'checkout', '--quiet', '-b', 'pr')
  await writeFile(join(origin, 'app.txt'), 'two\n')
  await git(origin, 'commit', '--quiet', '-am', 'two')
  const head = await git(origin, 'rev-parse', 'HEAD')
  await git(origin, 'update-ref', 'refs/pull/7/head', head)
  await git(origin, 'checkout', '--quiet', 'main')
  const clonesDir = join(root, 'clones')
  return {
    root,
    origin,
    clonesDir,
    base,
    head,
    access: (processes = nodeProcesses) =>
      createRepoAccess({
        processes,
        programs: { find: async () => '/opt/fake/gh' },
        env: { HOME: root, PATH: process.env['PATH'] },
        clonesDir,
        maxClonesBytes: null,
        timeouts: DEFAULT_TIMEOUTS,
        account: () => 'octo-owner',
        remoteUrl: () => `file://${origin}`,
      }),
    pull: { owner: 'acme', name: 'api', number: 7, headSha: head, baseSha: base },
  }
}

describe('every git call on a clone names its git directory', () => {
  it('holds for prepare, the diff, the changed files, the release with its tidy, and the checkout', async () => {
    const w = await world()
    const { processes, calls } = recording()
    const access = w.access(processes)
    const prepared = await access.prepare(w.pull)
    assert.equal(prepared.ok, true)
    if (!prepared.ok) return
    const clone = prepared.value
    assert.equal((await access.diff(clone, w.base, w.head, null)).ok, true)
    assert.equal((await access.changedFiles(clone, w.base, w.head)).ok, true)
    const ws = nodeWorkspace(processes, { PATH: process.env['PATH'] }, join(w.root, 'ws'))
    const checkout = await ws.checkout(clone, w.head)
    assert.equal(checkout.ok, true, JSON.stringify(checkout))
    await access.release(w.pull)
    await settled()
    assert.ok(calls.length > 8, 'the flows ran git')
    const bad = calls
      .map((call) => ({ call, why: problemWith(call) }))
      .filter((c) => c.why !== null)
      .map((c) => `${c.why}: git ${c.call.args.join(' ')}`)
    assert.deepEqual(bad, [])
  })
})

describe('the clone path', () => {
  it('must be absolute, because git runs with the clone as its working folder', async () => {
    const w = await world()
    const { processes, calls } = recording()
    await assert.rejects(
      w.access(processes).git('clones/acme/api.git', ['rev-parse']),
      /must be absolute/,
    )
    assert.deepEqual(calls, [])
  })

  it('refuses a null git directory and a working folder on any command but clone, so no call can walk up', async () => {
    const w = await world()
    const { processes, calls } = recording()
    const access = w.access(processes)
    await assert.rejects(access.git(null, ['rev-parse']), /only git clone/)
    await assert.rejects(access.git(null, ['rev-parse', '--absolute-git-dir']), /only git clone/)
    await assert.rejects(
      access.git(null, ['rev-parse', '--is-bare-repository'], { cwd: dir }),
      /only git clone/,
    )
    await assert.rejects(
      access.git(join(dir, 'x.git'), ['rev-parse'], { cwd: dir }),
      /only git clone/,
    )
    assert.deepEqual(calls, [])
    // the clone, the one null-directory call, still runs
    const next = recording()
    assert.equal((await w.access(next.processes).prepare(w.pull)).ok, true)
    assert.equal(next.calls.filter((c) => subcommandOf(c.args) === 'clone').length, 1)
  })

  it('refuses a clones folder that is not absolute when the access is made', async () => {
    assert.throws(
      () =>
        createRepoAccess({
          processes: nodeProcesses,
          programs: { find: async () => '/opt/fake/gh' },
          env: {},
          clonesDir: 'clones',
          maxClonesBytes: null,
          timeouts: DEFAULT_TIMEOUTS,
          account: () => null,
        }),
      /absolute/,
    )
  })
})

/** Every ref, HEAD and file under a repository's git folder with its size, so any write shows. */
async function snapshot(repo: string): Promise<string[]> {
  const gitDir = join(repo, '.git')
  const files: string[] = []
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) await walk(path)
      else files.push(`${relative(gitDir, path)} ${(await stat(path)).size}`)
    }
  }
  await walk(gitDir)
  files.push(await git(repo, 'for-each-ref'))
  return files.sort()
}

describe('a damaged clone folder inside another repository', () => {
  it('fails every clone operation and leaves the repository around it as it was', async () => {
    const w = await world()
    // The folders above the clone are a repository of their own (a home folder kept in git) that knows the origin.
    const parent = w.root
    const mine = await repoWith(parent, 'notes.txt', 'mine\n')
    await git(parent, 'remote', 'add', 'origin', `file://${w.origin}`)
    // The clone folder exists but is no repository: git would walk up to the parent and run there.
    const clone = join(w.clonesDir, 'acme', 'api.git')
    await mkdir(join(clone, 'objects'), { recursive: true })
    await writeFile(join(clone, 'stray.txt'), 'not a repository\n')
    const before = await snapshot(parent)
    const { processes, calls } = recording()
    const access = w.access(processes)
    const ws = nodeWorkspace(processes, { PATH: process.env['PATH'] }, join(dir, 'ws'))

    const fetched = await access.fetchInto(clone, '+refs/pull/7/head:refs/prowlet/pull/7')
    assert.ok('code' in fetched && fetched.code !== 0, 'the fetch failed')
    const wrote = await access.git(clone, ['update-ref', 'refs/prowlet/x', mine])
    assert.notEqual(wrote.code, 0)
    assert.equal((await access.diff(clone, mine, mine, null)).ok, false)
    assert.equal((await access.changedFiles(clone, mine, mine)).ok, false)
    assert.equal((await ws.checkout(clone, mine)).ok, false)
    assert.equal((await access.prepare(w.pull)).ok, false)
    await access.release(w.pull)
    await settled()

    assert.deepEqual(await snapshot(parent), before, 'the parent repository was not touched')
    assert.equal(await git(parent, 'for-each-ref', '--format=%(refname)', 'refs/prowlet'), '')
    assert.ok(calls.length > 0)
    assert.deepEqual(
      calls.map(problemWith).filter((p) => p !== null),
      [],
    )
  })
})
