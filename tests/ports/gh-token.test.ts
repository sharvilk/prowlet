import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
import {
  GH_TOO_OLD_SENTENCE,
  accountNoTokenSentence,
  accountSignedOutSentence,
} from '../../src/core/account.js'
import { TokenUnavailableError } from '../../src/core/github-errors.js'
import { ghEnv, ghTokenSource } from '../../src/ports/gh-token.js'
import { fixedClock } from '../fakes.js'

const SECRET = 'gho_aTestTokenNotARealOneAbcdefghijkl01'

const ran = (over: Partial<Ran>): Ran => ({
  exit: { code: 0, signal: null },
  stdout: `${SECRET}\n`,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...over,
})

function fakeGh(
  replies: (Ran | Error)[],
): ProcessPort & { calls: { file: string; args: readonly string[]; env: unknown }[] } {
  const calls: { file: string; args: readonly string[]; env: unknown }[] = []
  return {
    calls,
    run(file, args, options) {
      calls.push({ file, args, env: options.env })
      const next = replies.length > 1 ? replies.shift() : replies[0]
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next as Ran)
    },
  }
}

const env = {
  PATH: '/usr/bin',
  HOME: '/home/riley',
  AWS_SECRET_ACCESS_KEY: 'do-not-pass',
  GH_TOKEN: undefined,
}

describe('the token source', () => {
  it('asks `gh auth token` with an argument vector and only the variables gh needs', async () => {
    const processes = fakeGh([ran({})])
    const tokens = ghTokenSource({ processes, clock: fixedClock(), env, cwd: '/home/riley' })
    assert.equal(await tokens.get(), SECRET)
    assert.equal(processes.calls[0]?.file, 'gh')
    assert.deepEqual(processes.calls[0]?.args, ['auth', 'token', '--hostname', 'github.com'])
    const passed = processes.calls[0]?.env as Record<string, string | undefined>
    assert.equal(passed['PATH'], '/usr/bin')
    assert.equal('AWS_SECRET_ACCESS_KEY' in passed, false)
    assert.deepEqual(Object.keys(passed).sort(), [
      'GH_CONFIG_DIR',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'HOME',
      'PATH',
      'XDG_CONFIG_HOME',
    ])
    assert.deepEqual(Object.keys(ghEnv({ A: '1', HOME: 'h' })).includes('A'), false)
  })

  it('never passes GH_HOST on, so an Enterprise host cannot receive the request for github.com', async () => {
    const processes = fakeGh([ran({})])
    const hosted = {
      ...env,
      GH_HOST: 'github.enterprise.example',
      GH_CONFIG_DIR: '/home/riley/.gh',
    }
    await ghTokenSource({ processes, clock: fixedClock(), env: hosted, cwd: '/' }).get()
    const passed = processes.calls[0]?.env as Record<string, string | undefined>
    assert.equal('GH_HOST' in passed, false)
    assert.equal(passed['GH_CONFIG_DIR'], '/home/riley/.gh')
  })

  it('keeps the token for ten minutes, asks again after, and again after being told it is no good', async () => {
    const processes = fakeGh([ran({})])
    const clock = fixedClock(0)
    const tokens = ghTokenSource({ processes, clock, env, cwd: '/' })
    await tokens.get()
    clock.set(9 * 60_000)
    await tokens.get()
    assert.equal(processes.calls.length, 1)
    clock.set(10 * 60_000)
    await tokens.get()
    assert.equal(processes.calls.length, 2)
    tokens.invalidate()
    await tokens.get()
    assert.equal(processes.calls.length, 3)
  })

  it('asks once when two requests arrive together', async () => {
    const processes = fakeGh([ran({})])
    const tokens = ghTokenSource({ processes, clock: fixedClock(), env, cwd: '/' })
    await Promise.all([tokens.get(), tokens.get(), tokens.get()])
    assert.equal(processes.calls.length, 1)
  })

  const failures: [string, Ran | Error, RegExp][] = [
    [
      'gh is not installed',
      Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
      /was not found/,
    ],
    [
      'gh cannot start',
      Object.assign(new Error('boom'), { code: 'EACCES' }),
      /could not be started/,
    ],
    [
      'gh is signed out',
      ran({
        exit: { code: 1, signal: null },
        stdout: '',
        stderr: 'You are not logged into any GitHub hosts.\nmore',
      }),
      /not logged into any GitHub hosts/,
    ],
    ['gh prints nothing', ran({ stdout: '\n' }), /gave no token/],
    [
      'gh takes too long',
      ran({ timedOut: true, exit: { code: null, signal: 'SIGTERM' }, stdout: '' }),
      /too long/,
    ],
    ['gh prints a line of prose', ran({ stdout: 'not a token at all\n' }), /not a token/],
    ['gh prints a token with a newline inside', ran({ stdout: 'abc\ndef' }), /not a token/],
  ]
  for (const [name, reply, message] of failures) {
    it(`fails with a typed error when ${name}`, async () => {
      const tokens = ghTokenSource({
        processes: fakeGh([reply]),
        clock: fixedClock(),
        env,
        cwd: '/',
      })
      await assert.rejects(
        tokens.get(),
        (error: unknown) => error instanceof TokenUnavailableError && message.test(error.message),
      )
    })
  }

  it('never puts the token in an error, even if gh echoes it on stderr', async () => {
    const reply = ran({ exit: { code: 1, signal: null }, stderr: `failed with ${SECRET}` })
    const tokens = ghTokenSource({ processes: fakeGh([reply]), clock: fixedClock(), env, cwd: '/' })
    await assert.rejects(tokens.get(), (error: unknown) => {
      assert.ok(error instanceof TokenUnavailableError)
      assert.equal(JSON.stringify([error.message, error.stack]).includes(SECRET), false)
      return true
    })
  })
})

describe('the token source with an account pinned', () => {
  const failed = (stderr: string, code = 1): Ran =>
    ran({ exit: { code, signal: null }, stdout: '', stderr })

  it('passes --user exactly when an account is pinned', async () => {
    const processes = fakeGh([ran({})])
    const pinned = ghTokenSource({
      processes,
      clock: fixedClock(),
      env,
      cwd: '/',
      account: () => 'octo-owner',
    })
    assert.equal(await pinned.get(), SECRET)
    assert.deepEqual(processes.calls[0]?.args, [
      'auth',
      'token',
      '--hostname',
      'github.com',
      '--user=octo-owner',
    ])

    const none = fakeGh([ran({})])
    await ghTokenSource({
      processes: none,
      clock: fixedClock(),
      env,
      cwd: '/',
      account: () => null,
    }).get()
    assert.deepEqual(none.calls[0]?.args, ['auth', 'token', '--hostname', 'github.com'])
    const absent = fakeGh([ran({})])
    await ghTokenSource({ processes: absent, clock: fixedClock(), env, cwd: '/' }).get()
    assert.deepEqual(absent.calls[0]?.args, ['auth', 'token', '--hostname', 'github.com'])
  })

  it('passes an underscore login as one --user= argument', async () => {
    const processes = fakeGh([ran({})])
    await ghTokenSource({
      processes,
      clock: fixedClock(),
      env,
      cwd: '/',
      account: () => 'octo_owner',
    }).get()
    assert.deepEqual(processes.calls[0]?.args.slice(-1), ['--user=octo_owner'])
  })

  it('leaves GH_TOKEN and GITHUB_TOKEN out of the environment when pinned, and passes them on when not', async () => {
    const withTokens = { ...env, GH_TOKEN: 'a', GITHUB_TOKEN: 'b' }
    const pinned = fakeGh([ran({})])
    await ghTokenSource({
      processes: pinned,
      clock: fixedClock(),
      env: withTokens,
      cwd: '/',
      account: () => 'octo-owner',
    }).get()
    const seen = pinned.calls[0]?.env as Record<string, string | undefined>
    assert.equal('GH_TOKEN' in seen, false)
    assert.equal('GITHUB_TOKEN' in seen, false)
    assert.equal(seen['PATH'], '/usr/bin')
    const loose = fakeGh([ran({})])
    await ghTokenSource({ processes: loose, clock: fixedClock(), env: withTokens, cwd: '/' }).get()
    const open = loose.calls[0]?.env as Record<string, string | undefined>
    assert.equal(open['GH_TOKEN'], 'a')
    assert.equal(open['GITHUB_TOKEN'], 'b')
  })

  it('asks again, for the new account, when the pin changes, though a token is cached', async () => {
    const processes = fakeGh([ran({})])
    let account: string | null = null
    const tokens = ghTokenSource({
      processes,
      clock: fixedClock(),
      env,
      cwd: '/',
      account: () => account,
    })
    await tokens.get()
    await tokens.get()
    assert.equal(processes.calls.length, 1)
    account = 'octo-owner'
    await tokens.get()
    assert.equal(processes.calls.length, 2)
    assert.ok(processes.calls[1]?.args.includes('--user=octo-owner'))
  })

  const sentences: [string, Ran, string, string][] = [
    [
      'gh has no sign-in for the account',
      failed('no oauth token found for github.com account octo-owner'),
      accountSignedOutSentence('octo-owner'),
      'oauth',
    ],
    [
      'gh is too old to know --user',
      failed('unknown flag: --user\nUsage: gh auth token [flags]'),
      GH_TOO_OLD_SENTENCE,
      'Usage',
    ],
    [
      'gh exits cleanly with no token',
      ran({ stdout: '\n', stderr: 'something odd' }),
      accountNoTokenSentence('octo-owner'),
      'odd',
    ],
  ]
  for (const [name, reply, sentence, stderrWord] of sentences) {
    it(`says one fixed sentence when ${name}, never gh's own words`, async () => {
      const tokens = ghTokenSource({
        processes: fakeGh([reply]),
        clock: fixedClock(),
        env,
        cwd: '/',
        account: () => 'octo-owner',
      })
      await assert.rejects(tokens.get(), (error: unknown) => {
        assert.ok(error instanceof TokenUnavailableError)
        assert.equal(error.account, true)
        assert.equal(error.message, sentence)
        assert.equal(error.message.includes(stderrWord), false)
        return true
      })
    })
  }

  it('never puts the token in the sentence, even if gh echoes it', async () => {
    const tokens = ghTokenSource({
      processes: fakeGh([failed(`failed with ${SECRET}`)]),
      clock: fixedClock(),
      env,
      cwd: '/',
      account: () => 'octo-owner',
    })
    await assert.rejects(tokens.get(), (error: unknown) => {
      assert.ok(error instanceof TokenUnavailableError)
      assert.equal(JSON.stringify([error.message, error.stack]).includes(SECRET), false)
      return true
    })
  })

  it('keeps the older sentence, without the account flag, when nothing is pinned', async () => {
    const tokens = ghTokenSource({
      processes: fakeGh([failed('unknown flag: --user')]),
      clock: fixedClock(),
      env,
      cwd: '/',
    })
    await assert.rejects(
      tokens.get(),
      (error: unknown) =>
        error instanceof TokenUnavailableError &&
        error.account === false &&
        /gave no token/.test(error.message),
    )
  })
})
