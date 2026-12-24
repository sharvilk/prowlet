import assert from 'node:assert/strict'
import { mkdir, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { withCheckout } from '../../src/core/runner.js'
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

/** Files in each head: more objects than git's fetch keeps as loose ones, so every fetch adds a pack. */
const FILES_PER_HEAD = 150

type World = {
  origin: string
  clone: string
  base: string
  /** A new head for the pull request, as the origin serves it. */
  push(number: number): Promise<string>
  access(over?: {
    processes?: ProcessPort
    warn?: (line: string) => void
    tidyTimeoutMs?: number
  }): RepoAccess
  pull(number: number, head: string): Parameters<RepoAccess['prepare']>[0]
}

let worlds = 0
async function world(): Promise<World> {
  const root = join(dir, `world-${(worlds += 1)}`)
  const origin = join(root, 'origin')
  await mkdir(origin, { recursive: true })
  await git(origin, 'init', '--quiet', '--initial-branch=main')
  await git(origin, 'config', 'user.email', 'a@example.com')
  await git(origin, 'config', 'user.name', 'a')
  await writeFile(join(origin, 'app.txt'), 'one\n')
  await git(origin, 'add', '.')
  await git(origin, 'commit', '--quiet', '-m', 'base')
  const base = await git(origin, 'rev-parse', 'HEAD')
  const clonesDir = join(root, 'clones')
  let pushed = 0
  return {
    origin,
    clone: join(clonesDir, 'acme', 'api.git'),
    base,
    async push(number) {
      pushed += 1
      await git(origin, 'checkout', '--quiet', '-B', `pr-${number}`, base)
      for (let n = 0; n < FILES_PER_HEAD; n++) {
        await writeFile(join(origin, `f${n}.txt`), `head ${pushed} file ${n}\n`)
      }
      await git(origin, 'add', '.')
      await git(origin, 'commit', '--quiet', '-m', `head ${pushed}`)
      const head = await git(origin, 'rev-parse', 'HEAD')
      await git(origin, 'update-ref', `refs/pull/${number}/head`, head)
      await git(origin, 'checkout', '--quiet', 'main')
      await git(origin, 'branch', '--quiet', '-D', `pr-${number}`)
      return head
    },
    access(over = {}) {
      return createRepoAccess({
        processes: over.processes ?? nodeProcesses,
        programs: { find: async () => '/opt/fake/gh' },
        env: { HOME: root, PATH: process.env['PATH'] },
        clonesDir,
        maxClonesBytes: null,
        timeouts: DEFAULT_TIMEOUTS,
        account: () => 'octo-owner',
        remoteUrl: () => `file://${origin}`,
        ...(over.warn === undefined ? {} : { warn: over.warn }),
        ...(over.tidyTimeoutMs === undefined ? {} : { tidyTimeoutMs: over.tidyTimeoutMs }),
      })
    },
    pull: (number, head) => ({
      owner: 'acme',
      name: 'api',
      number,
      headSha: head,
      baseSha: base,
    }),
  }
}

const refsOf = async (clone: string): Promise<string[]> =>
  (await git(clone, 'for-each-ref', '--format=%(refname)', 'refs/prowlet'))
    .split('\n')
    .filter((ref) => ref !== '')

const packsOf = async (clone: string): Promise<number> =>
  (await readdir(join(clone, 'objects', 'pack'))).filter((name) => name.endsWith('.pack')).length

const looseOf = async (clone: string): Promise<number> =>
  Number((await git(clone, 'count-objects')).split(' ')[0])

/** Real git, with a hook to answer or delay a call; every call's subcommand is recorded. */
function watched(
  intercept?: (args: readonly string[]) => Promise<'fail' | undefined> | 'fail' | undefined,
) {
  const seen: string[] = []
  const processes: ProcessPort = {
    async run(file, args, options) {
      const sub = args.find((a) =>
        ['gc', 'fetch', 'clone', 'update-ref', 'for-each-ref'].includes(a),
      )
      if (file === 'git' && sub !== undefined) seen.push(sub)
      if (file === 'git' && (await intercept?.(args)) === 'fail') {
        return {
          exit: { code: 1, signal: null },
          stdout: '',
          stderr: 'no',
          truncated: false,
          timedOut: false,
          aborted: false,
          killed: false,
        }
      }
      return nodeProcesses.run(file, args, options)
    },
  }
  return { processes, seen }
}

describe('a clone stops growing with every review', () => {
  it('keeps no ref and a flat number of packs over 20 reviews of one pull request with a new head each time', async () => {
    const w = await world()
    const access = w.access()
    const packs: number[] = []
    for (let n = 1; n <= 20; n++) {
      const head = await w.push(7)
      const pull = w.pull(7, head)
      const prepared = await access.prepare(pull)
      assert.equal(prepared.ok, true, `review ${n} prepared`)
      // While the review runs, its own refs are in the clone.
      assert.equal(
        (await refsOf(w.clone)).filter((r) => r.startsWith('refs/prowlet/hold/')).length > 0,
        true,
      )
      const diff = await access.diff(w.clone, w.base, head, null)
      assert.equal(diff.ok, true)
      await access.release(pull)
      await settled()
      assert.deepEqual(await refsOf(w.clone), [], `no ref is left after review ${n}`)
      packs.push(await packsOf(w.clone))
    }
    // Git's own threshold (more than 10 packs) repacks; the count never passes it.
    assert.ok(Math.max(...packs) <= 11, `pack counts: ${packs.join(',')}`)
    assert.ok(packs.at(-1)! <= 11)
    // The packs are not the only way a clone grows: loose objects stay far below git's own limit.
    assert.ok((await looseOf(w.clone)) < 6700)
  })

  it('removes the refs an earlier version or a crash left behind, once nothing uses the clone', async () => {
    const w = await world()
    const access = w.access()
    const head = await w.push(7)
    const pull = w.pull(7, head)
    assert.equal((await access.prepare(pull)).ok, true)
    await access.release(pull)
    await settled()
    await git(w.clone, 'update-ref', 'refs/prowlet/pull/3', head)
    await git(w.clone, 'update-ref', `refs/prowlet/base/${w.base}`, w.base)
    await git(w.clone, 'update-ref', 'refs/prowlet/default', w.base)
    const again = w.pull(8, await w.push(8))
    assert.equal((await access.prepare(again)).ok, true)
    await access.release(again)
    await settled()
    assert.deepEqual(await refsOf(w.clone), ['refs/prowlet/default'])
  })
})

describe('a clone that is in use is left alone', () => {
  it('does not tidy while a review is running, and a checkout started before is whole afterwards', async () => {
    const w = await world()
    const { processes, seen } = watched()
    const access = w.access({ processes })
    const first = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(first)).ok, true)
    const env = { PATH: process.env['PATH'] }
    const deps = {
      processes: nodeProcesses,
      workspace: nodeWorkspace(nodeProcesses, env, dir),
      env,
      programs: { find: async () => undefined },
    }
    let entryCount = 0
    const result = await withCheckout(
      deps,
      { repoDir: w.clone, commit: first.headSha },
      async (root) => {
        // Another review of the same repository starts and ends while the first checkout is open.
        const second = w.pull(8, await w.push(8))
        assert.equal((await access.prepare(second)).ok, true)
        await access.release(second)
        await settled()
        assert.equal(seen.includes('gc'), false, 'no tidy ran under the running review')
        const entries = await deps.workspace.list(root)
        entryCount = entries.length
        return {}
      },
    )
    assert.equal('stage' in result, false)
    assert.equal(entryCount >= FILES_PER_HEAD, true)
    // Every object of the first head is still readable, and its own ref is still there.
    await git(w.clone, 'cat-file', '-e', `${first.headSha}^{tree}`)
    assert.equal((await refsOf(w.clone)).length > 0, true)
    await access.release(first)
    await settled()
    assert.equal(seen.includes('gc'), true, 'the clone is tidied once the last review is done')
    assert.deepEqual(await refsOf(w.clone), [])
  })

  it('keeps the refs another review of the repository still needs', async () => {
    const w = await world()
    const access = w.access()
    const a = w.pull(7, await w.push(7))
    const b = w.pull(8, await w.push(8))
    assert.equal((await access.prepare(a)).ok, true)
    assert.equal((await access.prepare(b)).ok, true)
    const both = await refsOf(w.clone)
    await access.release(a)
    await settled()
    const left = await refsOf(w.clone)
    assert.ok(
      left.length > 0 && left.length < both.length,
      'only the released review lost its refs',
    )
    // The one still running can still read what it fetched.
    await git(w.clone, 'cat-file', '-e', `${b.headSha}^{tree}`)
    assert.equal((await access.diff(w.clone, w.base, b.headSha, null)).ok, true)
    await access.release(b)
    await settled()
    assert.deepEqual(await refsOf(w.clone), [])
  })

  it('keeps one review of a pull request apart from another review of the same pull request', async () => {
    const w = await world()
    const access = w.access()
    const old = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(old)).ok, true)
    const next = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(next)).ok, true)
    await access.release(old)
    await settled()
    assert.equal((await access.diff(w.clone, w.base, next.headSha, null)).ok, true)
    assert.ok((await refsOf(w.clone)).length > 0)
    await access.release(next)
    await settled()
    assert.deepEqual(await refsOf(w.clone), [])
  })

  it('makes a review that starts during a tidy wait for it', async () => {
    const w = await world()
    let finish: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const { processes } = watched(async (args) => {
      if (args.includes('gc')) await gate
      return undefined
    })
    const access = w.access({ processes })
    const first = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(first)).ok, true)
    await access.release(first)
    // The tidy is now held at `gc`; a new review must not touch the clone before it ends.
    const second = w.pull(8, await w.push(8))
    let prepared = false
    const waiting = access.prepare(second).then((r) => {
      prepared = true
      return r
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(prepared, false)
    finish()
    assert.equal((await waiting).ok, true)
    await access.release(second)
    await settled()
  })
})

describe('a tidy that fails', () => {
  it('never fails a review, and is reported once per clone', async () => {
    const w = await world()
    const warnings: string[] = []
    const { processes } = watched((args) => (args.includes('gc') ? 'fail' : undefined))
    const access = w.access({ processes, warn: (line) => warnings.push(line) })
    for (let n = 0; n < 3; n++) {
      const pull = w.pull(7, await w.push(7))
      const prepared = await access.prepare(pull)
      assert.equal(prepared.ok, true)
      assert.equal((await access.diff(w.clone, w.base, pull.headSha, null)).ok, true)
      await access.release(pull)
      await settled()
    }
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /could not tidy the clone/)
    // The refs were still taken back, since that is not the part that failed.
    assert.deepEqual(await refsOf(w.clone), [])
  })

  it('does not fail the review when git cannot even be started for the tidy', async () => {
    const w = await world()
    const processes: ProcessPort = {
      run: async (file, args, options) => {
        if (args.includes('gc') || args.includes('for-each-ref')) throw new Error('cannot start')
        return nodeProcesses.run(file, args, options)
      },
    }
    const access = w.access({ processes })
    const pull = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(pull)).ok, true)
    await access.release(pull)
    await settled()
  })
})

describe('a prepare that does not succeed gives its use back', () => {
  it('leaves no ref behind and lets the clone be tidied when the head cannot be fetched', async () => {
    const w = await world()
    const { processes, seen } = watched()
    const access = w.access({ processes })
    const gone = w.pull(9, 'b'.repeat(40))
    const result = await access.prepare(gone)
    assert.equal(result.ok, false)
    await settled()
    assert.deepEqual(await refsOf(w.clone), [])
    // Giving the use back is what starts the tidy; one that was never given back would leave the clone untidied forever.
    assert.equal(seen.includes('for-each-ref'), true, 'a tidy ran after the failed prepare')
    // A later review of the clone is not held up by the failed one.
    const pull = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(pull)).ok, true)
    await access.release(pull)
    await settled()
  })

  it('gives back only its own claim when two prepares of one pull request run together and one fails', async () => {
    const w = await world()
    // The clone exists first, made by an earlier review of another pull request.
    const setup = w.access()
    const earlier = w.pull(5, await w.push(5))
    assert.equal((await setup.prepare(earlier)).ok, true)
    await setup.release(earlier)
    await settled()
    // Both prepares fetch the head; the second fetch is the one that fails.
    // The first fetch is held until the second prepare has started its own, so the commit is not yet in the clone
    // when the second prepare looks for it: both prepares always fetch, and the second one always fails.
    let fetches = 0
    let secondStarted: () => void = () => undefined
    const secondFetching = new Promise<void>((resolve) => {
      secondStarted = resolve
    })
    const { processes, seen } = watched(async (args) => {
      if (!args.includes('fetch')) return undefined
      if ((fetches += 1) === 2) {
        secondStarted()
        return 'fail'
      }
      let timer: NodeJS.Timeout | undefined
      const giveUp = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('the second prepare never started its fetch')),
          20_000,
        )
      })
      try {
        await Promise.race([secondFetching, giveUp])
      } finally {
        clearTimeout(timer)
      }
      return undefined
    })
    const access = w.access({ processes })
    // Both prepares ask for the same head, which is not in the clone yet; the barrier above makes both fetch it.
    const a = w.pull(7, await w.push(7))
    const b = { ...a }
    const [first, second] = await Promise.all([access.prepare(a), access.prepare(b)])
    assert.equal(fetches, 2, 'both prepares fetched the head')
    assert.equal([first.ok, second.ok].filter(Boolean).length, 1, 'exactly one prepare failed')
    await settled()
    const gcBefore = seen.filter((c) => c === 'gc').length
    // The one that succeeded is still using the clone: no tidy ran, and its release still finds its claim.
    assert.equal(gcBefore, 0, 'the clone is not tidied while the successful prepare is in use')
    assert.ok((await refsOf(w.clone)).length > 0, 'its refs are still there')
    assert.equal((await access.diff(w.clone, w.base, a.headSha, null)).ok, true)
    await access.release(a)
    await settled()
    assert.deepEqual(await refsOf(w.clone), [])
    assert.equal(seen.includes('gc'), true, 'the tidy ran once the last use ended')
  })
})

describe('a tidy has a bound', () => {
  it('removes thousands of packed stale refs in one call, inside the bound', async () => {
    const w = await world()
    const { processes, seen } = watched()
    const access = w.access({ processes })
    const first = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(first)).ok, true)
    await access.release(first)
    await settled()
    const head = first.headSha
    const lines = Array.from(
      { length: 3000 },
      (_, n) => `create refs/prowlet/pull/${n + 1} ${head}\n`,
    )
    const made = await nodeProcesses.run('git', ['update-ref', '--stdin'], {
      cwd: w.clone,
      env: { PATH: process.env['PATH'] },
      timeoutMs: 60_000,
      stdin: lines.join(''),
    })
    assert.equal(made.exit.code, 0)
    await git(w.clone, 'pack-refs', '--all')
    assert.equal((await refsOf(w.clone)).length, 3000)
    seen.length = 0
    const next = w.pull(8, await w.push(8))
    assert.equal((await access.prepare(next)).ok, true)
    await access.release(next)
    const started = Date.now()
    await settled()
    assert.ok(Date.now() - started < 30_000, 'the sweep did not take long')
    assert.deepEqual(await refsOf(w.clone), [])
    // The time bound above is loose; this call count is the real guard: one `update-ref` per stale ref would be 3000 calls.
    // The sweep is one update-ref for all of them (the review's own release makes the others).
    assert.ok(seen.filter((c) => c === 'update-ref').length <= 4, seen.join(','))
  })

  it('ends a prepare that is waiting for a tidy when it is stopped, and gives the count back', async () => {
    const w = await world()
    let finish: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const { processes, seen } = watched(async (args) => {
      if (args.includes('gc')) await gate
      return undefined
    })
    const access = w.access({ processes })
    const first = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(first)).ok, true)
    await access.release(first)
    // The tidy is held at gc.
    const controller = new AbortController()
    const second = w.pull(8, await w.push(8))
    const waiting = access.prepare(second, controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 200))
    controller.abort()
    const result = await waiting
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.failure.kind, 'aborted')
    finish()
    await settled()
    // The count is right: a later review enters, leaves, and is tidied again.
    seen.length = 0
    const third = w.pull(9, await w.push(9))
    assert.equal((await access.prepare(third)).ok, true)
    await access.release(third)
    await settled()
    assert.equal(seen.includes('gc'), true)
  })
})

/** Real git, except that a call whose arguments include `word` is answered with `answer`; update-ref input is recorded. */
function answering(word: string, answer: Partial<Ran>) {
  const stdins: string[] = []
  const calls: string[] = []
  const processes: ProcessPort = {
    async run(file, args, options) {
      const sub = args.find((a) => ['gc', 'for-each-ref', 'update-ref', 'fetch'].includes(a))
      if (file === 'git' && sub !== undefined) calls.push(sub)
      if (file === 'git' && args.includes('update-ref') && options.stdin !== undefined) {
        stdins.push(options.stdin)
      }
      if (file === 'git' && args.includes(word)) {
        return {
          exit: { code: 0, signal: null },
          stdout: '',
          stderr: '',
          truncated: false,
          timedOut: false,
          aborted: false,
          killed: false,
          ...answer,
        }
      }
      return nodeProcesses.run(file, args, options)
    },
  }
  return { processes, stdins, calls }
}

describe('a damaged clone folder inside another work tree', () => {
  it('is never tidied through the repository above it', async () => {
    const host = join(dir, 'host-tree')
    await mkdir(host, { recursive: true })
    await git(host, 'init', '--quiet', '--initial-branch=main')
    await git(host, 'config', 'user.email', 'a@example.com')
    await git(host, 'config', 'user.name', 'a')
    // A commit lets git start its own maintenance in the background, which can repack and prune this repository while
    // the loop below writes to it or the test lists its packs. PRowlet's tidy calls `gc --auto` itself, which this
    // setting does not stop, so a tidy that reached this repository would still repack it.
    await git(host, 'config', 'maintenance.auto', 'false')
    // More packs than the tidy's own threshold, so a tidy that reached this repository would repack it.
    for (let n = 0; n < 12; n++) {
      await writeFile(join(host, `file${n}.txt`), `${n}\n`)
      await git(host, 'add', '.')
      await git(host, 'commit', '--quiet', '-m', `c${n}`)
      await git(host, 'repack', '--quiet')
    }
    // A five-day-old commit nothing reaches: a prune with a one-day window would remove it.
    const tree = await git(host, 'write-tree')
    const dangling = await git(host, 'commit-tree', tree, '-m', 'dangling')
    const looseFile = join(host, '.git', 'objects', dangling.slice(0, 2), dangling.slice(2))
    const old = new Date(Date.now() - 5 * 24 * 3600 * 1000)
    await utimes(looseFile, old, old)
    const packsBefore = (await readdir(join(host, '.git', 'objects', 'pack'))).sort()
    const clone = join(host, 'clones', 'acme', 'api.git')
    await mkdir(clone, { recursive: true })
    const warnings: string[] = []
    const access = createRepoAccess({
      processes: nodeProcesses,
      programs: { find: async () => '/opt/fake/gh' },
      env: { HOME: host, PATH: process.env['PATH'] },
      clonesDir: join(host, 'clones'),
      maxClonesBytes: null,
      timeouts: DEFAULT_TIMEOUTS,
      account: () => 'octo-owner',
      remoteUrl: () => 'file:///nonexistent',
      warn: (line) => warnings.push(line),
    })
    const result = await access.prepare({
      owner: 'acme',
      name: 'api',
      number: 7,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
    })
    assert.equal(result.ok, false)
    await settled()
    assert.deepEqual((await readdir(join(host, '.git', 'objects', 'pack'))).sort(), packsBefore)
    await git(host, 'cat-file', '-e', dangling)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /not a bare repository/)
  })
})

describe('a clone folder that is a link', () => {
  it('is not tidied through the link', async () => {
    const root = join(dir, 'linked')
    const work = join(root, 'work')
    const target = join(root, 'elsewhere.git')
    await mkdir(work, { recursive: true })
    await git(work, 'init', '--quiet', '--initial-branch=main')
    await git(work, 'config', 'user.email', 'a@example.com')
    await git(work, 'config', 'user.name', 'a')
    await git(work, 'config', 'maintenance.auto', 'false')
    await git(root, 'init', '--quiet', '--bare', target)
    // The dangling commit below is made in the bare target, which needs its own identity where none is global (CI).
    await git(root, '--git-dir', target, 'config', 'user.email', 'a@example.com')
    await git(root, '--git-dir', target, 'config', 'user.name', 'a')
    // A push lets the receiving side start its own maintenance in the background, which can rewrite the packs while
    // the test lists them. Only the receiving side's automatic run is turned off: PRowlet's tidy calls `gc --auto`
    // itself, which these settings do not stop, so a tidy through the link would still repack the twelve packs.
    await git(root, '--git-dir', target, 'config', 'receive.autogc', 'false')
    await git(root, '--git-dir', target, 'config', 'maintenance.auto', 'false')
    for (let n = 0; n < 12; n++) {
      await writeFile(join(work, `file${n}.txt`), `${n}\n`)
      await git(work, 'add', '.')
      await git(work, 'commit', '--quiet', '-m', `c${n}`)
      await git(work, 'push', '--quiet', target, 'main')
      await git(root, '--git-dir', target, 'repack', '--quiet')
    }
    const tree = await git(root, '--git-dir', target, 'rev-parse', 'main^{tree}')
    const dangling = await git(root, '--git-dir', target, 'commit-tree', tree, '-m', 'dangling')
    const loose = join(target, 'objects', dangling.slice(0, 2), dangling.slice(2))
    const old = new Date(Date.now() - 5 * 24 * 3600 * 1000)
    await utimes(loose, old, old)
    const packsBefore = (await readdir(join(target, 'objects', 'pack'))).sort()
    const clonesDir = join(root, 'clones')
    await mkdir(join(clonesDir, 'acme'), { recursive: true })
    await symlink(target, join(clonesDir, 'acme', 'api.git'))
    const warnings: string[] = []
    const access = createRepoAccess({
      processes: nodeProcesses,
      programs: { find: async () => '/opt/fake/gh' },
      env: { HOME: root, PATH: process.env['PATH'] },
      clonesDir,
      maxClonesBytes: null,
      timeouts: DEFAULT_TIMEOUTS,
      account: () => 'octo-owner',
      remoteUrl: () => 'file:///nonexistent',
      warn: (line) => warnings.push(line),
    })
    await access.prepare({
      owner: 'acme',
      name: 'api',
      number: 7,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
    })
    await settled()
    assert.deepEqual((await readdir(join(target, 'objects', 'pack'))).sort(), packsBefore)
    await git(root, '--git-dir', target, 'cat-file', '-e', dangling)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /is a link/)
  })
})

describe('a review pins what it uses', () => {
  it('holds the head and the base with refs even when both are already in the clone, and drops them on release', async () => {
    const w = await world()
    const access = w.access()
    const pull = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(pull)).ok, true)
    await access.release(pull)
    await settled()
    // The clone now has both commits and no ref reaches the head: the next prepare fetches nothing.
    const again = await access.prepare(pull)
    assert.equal(again.ok, true)
    const held = (await git(w.clone, 'for-each-ref', '--format=%(objectname)', 'refs/prowlet/hold'))
      .split('\n')
      .sort()
    assert.deepEqual(held, [w.base, pull.headSha].sort())
    await access.release(pull)
    await settled()
    assert.deepEqual(await refsOf(w.clone), [])
  })
})

describe('a tidy list or deadline that goes wrong', () => {
  it('removes the whole lines of a listing cut at the output cap and leaves the rest', async () => {
    const w = await world()
    const cut = answering('for-each-ref', {
      exit: { code: null, signal: 'SIGTERM' },
      stdout: 'refs/prowlet/pull/1\nrefs/prowlet/pull/2\nrefs/prowl',
      stdoutTruncated: true,
    })
    const access = w.access({ processes: cut.processes })
    const pull = w.pull(7, await w.push(7))
    assert.equal((await access.prepare(pull)).ok, true)
    await access.release(pull)
    await settled()
    assert.deepEqual(cut.stdins, ['delete refs/prowlet/pull/1\ndelete refs/prowlet/pull/2\n'])
  })

  it('does not tidy a clone again for a day after a tidy ran out of time, and says so once', async () => {
    const w = await world()
    const warnings: string[] = []
    const hung = answering('gc', { exit: { code: null, signal: 'SIGTERM' }, timedOut: true })
    const access = w.access({
      processes: hung.processes,
      warn: (line) => warnings.push(line),
      tidyTimeoutMs: 400,
    })
    for (let n = 0; n < 3; n++) {
      const pull = w.pull(7, await w.push(7))
      assert.equal((await access.prepare(pull)).ok, true)
      await access.release(pull)
      await settled()
    }
    assert.equal(hung.calls.filter((c) => c === 'gc').length, 1, 'only the first tidy ran gc')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /not tried again for 24 hours/)
  })
})

describe('a second review inside another one, in the same repository', () => {
  it('leaves the first one its checkout, its refs and its objects, and tidies nothing under it', async () => {
    const w = await world()
    const seen = watched()
    const access = w.access({ processes: seen.processes })
    const temp = join(dir, `nested-temp-${worlds}`)
    const env = { PATH: process.env['PATH'] }
    const deps = {
      processes: nodeProcesses,
      workspace: nodeWorkspace(nodeProcesses, env, temp),
      env,
      programs: { find: async () => '/opt/fake/gh' },
    }
    const first = w.pull(1, await w.push(1))
    const prepared = await access.prepare(first)
    assert.ok(prepared.ok)

    const outer = await withCheckout(
      deps,
      { repoDir: w.clone, commit: first.headSha },
      async (root) => {
        const before = await readdir(root)
        const held = await refsOf(w.clone)
        // the other review, from its fetch to its cleanup
        const second = w.pull(2, await w.push(2))
        assert.ok((await access.prepare(second)).ok)
        const inner = await withCheckout(
          deps,
          { repoDir: w.clone, commit: second.headSha },
          async (other) => {
            const done: { cleanupWarning?: string; other: string } = { other }
            return done
          },
        )
        assert.ok('other' in inner)
        await access.release(second)
        await settled()
        assert.ok(!seen.seen.includes('gc'), 'no tidy while the first review uses the clone')
        assert.deepEqual(await readdir(root), before)
        assert.deepEqual(await refsOf(w.clone), held, 'only its own refs went')
        assert.equal((await readdir(join(temp, 'prowlet-workspaces'))).length, 1)
        const changed = await access.changedBetween(w.clone, w.base, first.headSha)
        assert.equal(changed?.length, FILES_PER_HEAD)
        const done: { cleanupWarning?: string; files: number } = { files: before.length }
        return done
      },
    )
    assert.ok('files' in outer)
    await access.release(first)
    await settled()
    assert.ok(seen.seen.includes('gc'), 'and it is tidied once nobody uses it')
  })
})
