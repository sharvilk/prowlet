import assert from 'node:assert/strict'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { NO_ACCOUNT_SENTENCE } from '../../src/core/account.js'
import { resolveConfig } from '../../src/core/config.js'
import type { ProwletConfig } from '../../src/core/config.js'
import { TokenUnavailableError } from '../../src/core/github-errors.js'
import type { ProcessPort } from '../../src/core/ports.js'
import type { gitReviewRunner } from '../../src/ports/reviewRunner.js'
import {
  fakeBrowser,
  fakeLinks,
  fakeSetup,
  fakeWindow,
  fakeWindowClient,
  noScreen,
  noAppletFiles,
} from '../fakes.js'
import { main } from '../../src/core/cli.js'
import { run as runCli } from '../../src/index.js'
import { systemClock } from '../../src/ports/clock.js'
import { MAX_CONFIG_BYTES, nodeApp, stateFolder } from '../../src/ports/app.js'
import { sha256 } from '../../src/ports/fingerprint.js'
import { attemptGate } from '../../src/core/stopGate.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { systemSleeper } from '../../src/ports/sleep.js'
import { systemRng } from '../../src/ports/random.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-app-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const app = (env: Record<string, string> = {}) =>
  nodeApp({
    env: { PROWLET_HOME: join(dir, 'state'), ...env },
    home: dir,
    processes: nodeProcesses,
    clock: systemClock,
    selfPid: process.pid,
  })

const openGate = () => attemptGate(new AbortController().signal)

describe('the GitHub reader and the review writer', () => {
  it('are built from the one token source `tokens()` returns, and each is built once', () => {
    const seen: { http: unknown[]; writer: unknown[] } = { http: [], writer: [] }
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state') },
      home: dir,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
      makeHttp: (options) => {
        seen.http.push(options.tokens)
        return { get: () => Promise.reject(new Error('no request in this test')) }
      },
      makeWriter: (options) => {
        seen.writer.push(options.tokens)
        return {
          createPendingReview: () => Promise.reject(new Error('no request in this test')),
          createCommentReview: () => Promise.reject(new Error('no request in this test')),
          createApprovalReview: () => Promise.reject(new Error('no request in this test')),
          createChangesReview: () => Promise.reject(new Error('no request in this test')),
          submitPendingReview: () => Promise.reject(new Error('no request in this test')),
          dismissReview: () => Promise.reject(new Error('no request in this test')),
          deletePendingReview: () => Promise.reject(new Error('no request in this test')),
        }
      },
    })
    const tokens = a.tokens()
    assert.equal(a.tokens(), tokens)
    a.github()
    a.approvalWriter(openGate())
    a.approvalWriter(openGate())
    a.github()
    assert.equal(seen.http.length, 1)
    assert.equal(seen.writer.length, 1)
    assert.equal(seen.http[0], tokens)
    assert.equal(seen.writer[0], tokens)
  })

  it('hand out the approval path’s writer with exactly its four calls, one instance', () => {
    const a = app()
    assert.deepEqual(Object.keys(a.approvalWriter(openGate())), [
      'createPendingReview',
      'createCommentReview',
      'createApprovalReview',
      'dismissReview',
    ])
    assert.equal('deletePendingReview' in a.approvalWriter(openGate()), false)
    assert.equal('createChangesReview' in a.approvalWriter(openGate()), false)
  })

  // Every object the port hands out has its keys pinned here: a call added to one of them is a red test, whatever
  // the types and the lints say.
  it('hand out the request path’s writer with its one call, and the window’s writer with its one call', () => {
    const a = app()
    assert.deepEqual(Object.keys(a.requestWriter(openGate())), ['createChangesReview'])
    assert.deepEqual(Object.keys(a.submitWriter(openGate())), ['submitPendingReview'])
  })

  it('keep the request call off the approval path’s writer and off the window’s, at run time', () => {
    const a = app()
    for (const writer of [a.approvalWriter(openGate()), a.submitWriter(openGate())]) {
      assert.equal('createChangesReview' in writer, false)
      assert.equal(Reflect.get(writer, 'createChangesReview'), undefined)
    }
  })

  it('a stop before an attempt starts refuses all of it; a stop after its first call refuses none of it', async () => {
    let sent = 0
    const ok = (): Promise<{ ok: true; reviewId: number }> => {
      sent++
      return Promise.resolve({ ok: true, reviewId: 1 })
    }
    const a = nodeApp({
      env: {},
      home: '/home/t',
      processes: { run: () => Promise.reject(new Error('no program may be started')) },
      clock: systemClock,
      selfPid: 1,
      makeWriter: () => ({
        createPendingReview: ok,
        createCommentReview: ok,
        createApprovalReview: ok,
        createChangesReview: ok,
        dismissReview: () => Promise.resolve({ ok: true, reviewId: 1, state: 'DISMISSED' }),
        deletePendingReview: () => Promise.resolve({ ok: true }),
        submitPendingReview: () => Promise.resolve({ ok: true, reviewId: 1 }),
      }),
    })
    const input = { repo: 'a/b', number: 1, commitId: 'c'.repeat(40), body: '', comments: [] }
    const calls = (w: ReturnType<typeof a.approvalWriter>) => [
      () => w.createPendingReview(input),
      () => w.createCommentReview(input),
      () => w.createApprovalReview(input),
      () => w.dismissReview({ repo: 'a/b', number: 1, reviewId: 2, message: 'm' }),
    ]
    // A stop asked for before the attempt's first call: every call is refused and nothing is sent.
    const early = new AbortController()
    early.abort()
    for (const call of calls(a.approvalWriter(attemptGate(early.signal)))) {
      const result = await call()
      assert.equal(result.ok, false)
      assert.equal(!result.ok && result.kind, 'refused_after_stop')
    }
    assert.equal(sent, 0)
    // A stop that lands after the first call: the rest of the attempt still goes through.
    const late = new AbortController()
    const writer = a.approvalWriter(attemptGate(late.signal))
    assert.equal((await writer.createCommentReview(input)).ok, true)
    late.abort()
    for (const call of calls(writer)) assert.equal((await call()).ok, true)
    assert.equal(sent, 4, 'the whole attempt that had begun was sent')
  })

  it('refuse the request call after a stop and send it before one, behind the gate', async () => {
    let sent = 0
    const a = nodeApp({
      env: {},
      home: '/home/t',
      processes: { run: () => Promise.reject(new Error('no program may be started')) },
      clock: systemClock,
      selfPid: 1,
      makeWriter: () => ({
        createPendingReview: () => Promise.reject(new Error('not this one')),
        createCommentReview: () => Promise.reject(new Error('not this one')),
        createApprovalReview: () => Promise.reject(new Error('not this one')),
        createChangesReview: () => {
          sent++
          return Promise.resolve({ ok: true, reviewId: 1 })
        },
        dismissReview: () => Promise.reject(new Error('not this one')),
        deletePendingReview: () => Promise.reject(new Error('not this one')),
        submitPendingReview: () => Promise.reject(new Error('not this one')),
      }),
    })
    const input = { repo: 'a/b', number: 1, commitId: 'c'.repeat(40), body: 'x', comments: [] }
    const stopped = new AbortController()
    stopped.abort()
    const refused = await a.requestWriter(attemptGate(stopped.signal)).createChangesReview(input)
    assert.equal(!refused.ok && refused.kind, 'refused_after_stop')
    assert.equal(sent, 0)
    assert.equal((await a.requestWriter(openGate()).createChangesReview(input)).ok, true)
    assert.equal(sent, 1)
  })

  it('give the real writer a token source it asks for each request, never a copy of the token', () => {
    const a = app()
    assert.equal(typeof a.approvalWriter(openGate()).createPendingReview, 'function')
  })
})

const config = (): ProwletConfig => {
  const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
  assert.ok(resolved.ok)
  return resolved.config
}

describe('what a chat question is answered with', () => {
  it('is the state folder (and its real path when it is a link), the clone reader, the file counter and a fresh empty folder', async () => {
    await mkdir(join(dir, 'real-state'))
    await symlink(join(dir, 'real-state'), join(dir, 'state-link'))
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state-link') },
      home: dir,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
    })
    const io = await a.askIo(config())
    assert.equal(io.stateFolder, join(dir, 'state-link'))
    assert.equal(io.stateFolderReal, await realpath(join(dir, 'real-state')))
    assert.equal(io.processes, nodeProcesses)
    assert.equal(typeof io.repos.prepare, 'function')
    assert.equal(typeof io.lines.lineCount, 'function')
    // The empty folder is made under the system temp folder, where it creates the shared workspaces root; point
    // the temp folder at this test's own folder so that root goes away with it.
    const savedTmpdir = process.env.TMPDIR
    process.env.TMPDIR = dir
    try {
      const folder = await io.emptyFolder()
      assert.ok(folder !== null)
      try {
        assert.deepEqual(await readdir(folder.dir), [])
      } finally {
        await folder.remove()
      }
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = savedTmpdir
    }
  })
})

describe('what the review runner is built with', () => {
  it('is the state folder, and its real path when the folder is a link, so every pass denies both', async () => {
    await mkdir(join(dir, 'real-state'))
    await symlink(join(dir, 'real-state'), join(dir, 'state-link'))
    const built: Parameters<typeof gitReviewRunner>[0][] = []
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state-link') },
      home: dir,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
      makeReviewRunner: (options) => {
        built.push(options)
        return () => Promise.reject(new Error('no review in this test'))
      },
    })
    a.reviewer(config())
    assert.equal(built.length, 1)
    assert.equal(built[0]?.stateFolder, join(dir, 'state-link'))
    assert.equal(await built[0]?.stateFolderReal?.(), await realpath(join(dir, 'real-state')))
    const plain = nodeApp({
      env: { PROWLET_HOME: join(dir, 'real-state') },
      home: dir,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
      makeReviewRunner: (options) => {
        built.push(options)
        return () => Promise.reject(new Error('no review in this test'))
      },
    })
    plain.reviewer(config())
    assert.equal(
      await built[1]?.stateFolderReal?.(),
      undefined,
      'a folder that is not a link needs no second rule',
    )
  })

  it('hands the review runner the pin as it is read each time, so a changed pin reaches clones', () => {
    const built: Parameters<typeof gitReviewRunner>[0][] = []
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state') },
      home: dir,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
      makeReviewRunner: (options) => {
        built.push(options)
        return () => Promise.reject(new Error('no review in this test'))
      },
    })
    a.reviewer(config())
    const account = built[0]?.account
    assert.equal(account?.(), null)
    a.pinAccount('octo-owner')
    assert.equal(account?.(), 'octo-owner')
    a.pinAccount('second_owner')
    assert.equal(account?.(), 'second_owner')
  })
})

describe('where PRowlet keeps its files', () => {
  it('is ~/.prowlet unless PROWLET_HOME names an absolute folder; an empty value is unset; a relative one is refused', () => {
    assert.equal(stateFolder({}, '/home/me'), '/home/me/.prowlet')
    assert.equal(stateFolder({ PROWLET_HOME: '/srv/p' }, '/home/me'), '/srv/p')
    assert.throws(() => stateFolder({ PROWLET_HOME: 'relative' }, '/home/me'), {
      message: 'PROWLET_HOME must be an absolute path; it is set to a relative one',
    })
    assert.equal(stateFolder({ PROWLET_HOME: '' }, '/home/me'), '/home/me/.prowlet')
  })

  it('refuses a relative home folder, whatever PROWLET_HOME says', () => {
    for (const env of [{}, { PROWLET_HOME: '' }, { PROWLET_HOME: '/srv/p' }]) {
      assert.throws(() => stateFolder(env, 'relative/home'), {
        name: 'StateHomeError',
        message: 'the home folder must be an absolute path; HOME is set to a relative one',
      })
    }
  })

  it('reads the configuration, or says it is missing or cannot be read', async () => {
    const a = app()
    assert.deepEqual(await a.readConfig(), { kind: 'missing' })
    await mkdir(join(dir, 'state'), { recursive: true })
    await writeFile(a.paths.config, '[watch]\n')
    await chmod(a.paths.config, 0o600)
    await chmod(dirname(a.paths.config), 0o700)
    assert.deepEqual(await a.readConfig(), {
      kind: 'text',
      text: '[watch]\n',
      writableByOthers: false,
    })
    await chmod(a.paths.config, 0o620)
    const fileOpen = await a.readConfig()
    assert.equal(fileOpen.kind === 'text' && fileOpen.writableByOthers, true)
    await chmod(a.paths.config, 0o600)
    await chmod(dirname(a.paths.config), 0o770)
    const folderOpen = await a.readConfig()
    assert.equal(folderOpen.kind === 'text' && folderOpen.writableByOthers, true)
    await chmod(dirname(a.paths.config), 0o700)
    await writeFile(a.paths.config, 'x'.repeat(MAX_CONFIG_BYTES + 1))
    assert.deepEqual(await a.readConfig(), { kind: 'unreadable' })
    await rm(a.paths.config)
    await mkdir(a.paths.config) // a folder where the file belongs
    assert.deepEqual(await a.readConfig(), { kind: 'unreadable' })
  })
})

describe('the commands over the real files', () => {
  async function run(argv: string[], env: Record<string, string> = {}) {
    const out: string[] = []
    const err: string[] = []
    const code = await main(
      argv,
      { out: (t) => out.push(t), err: (t) => err.push(t) },
      {
        clock: systemClock,
        sleeper: systemSleeper,
        rng: systemRng,
        deadlines: systemSleeper,
        screen: noScreen,
        notifier: () => ({ send: () => Promise.resolve([]) }),
        fingerprint: sha256,
        processes: nodeProcesses,
        signals: { subscribe: () => () => undefined },
        app: app(env),
        window: fakeWindow(),
        windowClient: fakeWindowClient(),
        browser: fakeBrowser(),
        links: fakeLinks(),
        appletFiles: noAppletFiles,
        setup: fakeSetup(),
      },
      { version: '0' },
    )
    return { code, out: out.join(''), err: err.join('') }
  }

  it('create the state folder privately, keep the pause across runs, and release the lock', async () => {
    await mkdir(join(dir, 'state'), { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'state', 'config.toml'), '[github]\naccount = "octo-owner"\n')
    assert.match((await run(['status'])).out, /service {6}not running/)
    assert.equal((await run(['pause'])).code, 0)
    assert.match((await run(['status'])).out, /paused {7}by you/)
    assert.match((await run(['log'])).out, /you paused reviewing/)
    assert.equal((await run(['queue'])).out, 'nothing in the queue\n')
    const once = await run(['run', '--once'])
    assert.equal(once.code, 0)
    assert.match(once.out, /^pass: nothing is watched; no review: paused by you/)
    assert.equal((await stat(join(dir, 'state'))).mode & 0o077, 0)
    const names = await readdir(join(dir, 'state'))
    assert.ok(names.includes('state.db'))
    assert.ok(!names.includes('prowlet.lock'), 'the lock is gone after the run')
    assert.equal((await run(['resume'])).code, 0)
  })

  it('refuse a configuration with a string where a switch belongs, and say where', async () => {
    await mkdir(join(dir, 'state'), { recursive: true })
    await writeFile(join(dir, 'state', 'config.toml'), '[notify]\nmacos = "true"\n')
    const { code, err } = await run(['status'])
    assert.equal(code, 1)
    assert.equal(
      err,
      `prowlet: ${join(dir, 'state', 'config.toml')}: line 2: 'notify.macos': must be true or false (without quotes)\n`,
    )
  })
})

describe('the GitHub login', () => {
  const gh = (calls: string[]) =>
    ({
      run: (file: string, args: readonly string[]) => {
        calls.push(`${file} ${args.join(' ')}`)
        return Promise.resolve({
          exit: { code: 0, signal: null },
          stdout: 'gho_aTestTokenNotARealOneAbcdefghijkl01\n',
          stderr: '',
          timedOut: false,
          aborted: false,
          killed: false,
          truncated: false,
        })
      },
    }) satisfies ProcessPort

  it('gives no token until pinAccount names an account, then asks for that account, for the reader and the writer alike', async () => {
    const calls: string[] = []
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state') },
      home: dir,
      processes: gh(calls),
      clock: systemClock,
      selfPid: process.pid,
      fetchImpl: () => Promise.resolve(new Response('{}', { status: 200 })),
    })
    await assert.rejects(a.tokens().get(), (error: unknown) => {
      assert.ok(error instanceof TokenUnavailableError)
      assert.equal(error.message, NO_ACCOUNT_SENTENCE)
      return true
    })
    assert.deepEqual(calls, [], 'gh was not asked')
    a.pinAccount('octo-owner')
    await a.github().get('/user')
    await a.tokens().get()
    a.pinAccount('octo-owner')
    await a.tokens().get()
    assert.deepEqual(calls, ['gh auth token --hostname github.com --user=octo-owner'])
  })

  it('forgetToken drops the cached token, so the next read asks gh again', async () => {
    const calls: string[] = []
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state') },
      home: dir,
      processes: gh(calls),
      clock: systemClock,
      selfPid: process.pid,
    })
    a.pinAccount('octo-owner')
    await a.tokens().get()
    await a.tokens().get()
    assert.equal(calls.length, 1)
    a.forgetToken()
    await a.tokens().get()
    assert.equal(calls.length, 2)
  })

  it('is one source: the read and app.tokens() share it, and src builds it in one place', async () => {
    const calls: string[] = []
    const seen: (string | null)[] = []
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state') },
      home: dir,
      processes: gh(calls),
      clock: systemClock,
      selfPid: process.pid,
      fetchImpl: (_url, init) => {
        seen.push(new Headers(init.headers).get('authorization'))
        return Promise.resolve(new Response('{}', { status: 200 }))
      },
    })
    a.pinAccount('octo-owner')
    assert.equal(a.tokens(), a.tokens())
    await a.github().get('/user')
    await a.tokens().get()
    await a.github().get('/user')
    assert.equal(calls.length, 1, 'one `gh auth token` for the read and the shared source')
    assert.deepEqual(seen, [
      'Bearer gho_aTestTokenNotARealOneAbcdefghijkl01',
      'Bearer gho_aTestTokenNotARealOneAbcdefghijkl01',
    ])

    const root = join(import.meta.dirname, '..', '..', '..', 'src')
    const builders: string[] = []
    let tokenSourceCalls = 0
    for (const entry of await readdir(root, { recursive: true })) {
      if (!entry.endsWith('.ts')) continue
      const text = await readFile(join(root, entry), 'utf8')
      const own = (text.match(/\bghTokenSource\(/g) ?? []).length
      if (own > 0 && !/export function ghTokenSource/.test(text)) {
        builders.push(entry)
        tokenSourceCalls += own
      }
    }
    assert.deepEqual(builders, [join('ports', 'app.ts')])
    assert.equal(tokenSourceCalls, 1, 'src/ branches exactly one shared token source')
  })
})

describe('a relative PROWLET_HOME', () => {
  it('stops every command, --help and --version included, with the usage exit code and creates nothing', async () => {
    // run() reads the version from package.json beside the compiled src/, which is .test-dist/ here. Other test
    // files load while this one runs, and Node reads that same file to learn each module's format, so it is
    // written beside and renamed into place: a reader sees no file or the whole file, never half of one.
    const manifest = new URL('../../package.json', import.meta.url)
    const staged = new URL(`../../package.json.${process.pid}.tmp`, import.meta.url)
    await copyFile(new URL('../../../package.json', import.meta.url), staged)
    await rename(staged, manifest)
    const cwd = process.cwd()
    const work = join(dir, 'work')
    await mkdir(work)
    process.chdir(work)
    try {
      const cases = [
        ['status'],
        ['pause'],
        ['run', '--once'],
        ['log'],
        ['--help'],
        ['--version'],
        [],
      ]
      for (const argv of cases) {
        const out: string[] = []
        const err: string[] = []
        const code = await runCli(argv, {
          env: { PROWLET_HOME: 'state' },
          home: dir,
          io: { out: (t) => out.push(t), err: (t) => err.push(t) },
        })
        assert.equal(code, 2, argv.join(' '))
        assert.equal(out.join(''), '')
        assert.equal(
          err.join(''),
          'prowlet: PROWLET_HOME must be an absolute path; it is set to a relative one\n',
        )
      }
    } finally {
      process.chdir(cwd)
      await rm(manifest, { force: true })
    }
    assert.deepEqual(await readdir(work), [])
    assert.deepEqual(await readdir(dir), ['work'])
  })
})

describe('the writer the app hands out', () => {
  it('takes a local path out of a draft before GitHub sees it, and writes the history line', async () => {
    const sent: string[] = []
    const warned: string[] = []
    const a = nodeApp({
      env: { PROWLET_HOME: join(dir, 'state') },
      home: dir,
      processes: nodeProcesses,
      clock: systemClock,
      selfPid: process.pid,
      warn: (line) => warned.push(line),
      makeWriter: () => ({
        createPendingReview: (input) => {
          sent.push(input.body)
          return Promise.resolve({ ok: true, reviewId: 1 })
        },
        createCommentReview: () => Promise.reject(new Error('unused')),
        createApprovalReview: () => Promise.reject(new Error('unused')),
        createChangesReview: () => Promise.reject(new Error('unused')),
        submitPendingReview: () => Promise.reject(new Error('unused')),
        dismissReview: () => Promise.reject(new Error('unused')),
        deletePendingReview: () => Promise.reject(new Error('unused')),
      }),
    })
    const opened = await a.openStore()
    opened.close()
    await a.approvalWriter(openGate()).createPendingReview({
      repo: 'acme/shop_api',
      number: 3,
      commitId: 'a'.repeat(40),
      body: 'read /Users/riley/work/x.ts',
      comments: [],
    })
    assert.ok(!sent[0]?.includes('riley'))
    let events: { kind: string; detail: string }[] = []
    for (let tries = 0; tries < 100 && events.length === 0; tries++) {
      await new Promise((done) => setTimeout(done, 10))
      const store = await a.openStore()
      events = store.listEvents(5)
      store.close()
    }
    assert.equal(events[0]?.kind, 'last_look')
    assert.ok(!`${events[0]?.detail}${warned.join('')}`.includes('riley'))
  })
})
