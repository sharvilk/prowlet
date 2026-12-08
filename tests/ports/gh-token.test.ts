import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
import {
  GH_TOO_OLD_SENTENCE,
  NO_ACCOUNT_SENTENCE,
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

const PIN = 'octo-owner'

/** A token source pinned to `PIN` unless the test says otherwise. */
const pinnedTo = (
  processes: ProcessPort,
  over: Partial<Parameters<typeof ghTokenSource>[0]> = {},
): ReturnType<typeof ghTokenSource> =>
  ghTokenSource({ processes, clock: fixedClock(), env, cwd: '/', account: () => PIN, ...over })

describe('the token source', () => {
  it('asks `gh auth token` for the pinned login, with an argument vector and only the variables gh needs', async () => {
    const processes = fakeGh([ran({})])
    const tokens = pinnedTo(processes, { cwd: '/home/riley' })
    assert.equal(await tokens.get(), SECRET)
    assert.equal(processes.calls[0]?.file, 'gh')
    assert.deepEqual(processes.calls[0]?.args, [
      'auth',
      'token',
      '--hostname',
      'github.com',
      '--user=octo-owner',
    ])
    const passed = processes.calls[0]?.env as Record<string, string | undefined>
    assert.equal(passed['PATH'], '/usr/bin')
    assert.equal('AWS_SECRET_ACCESS_KEY' in passed, false)
    assert.deepEqual(Object.keys(passed).sort(), [
      'GH_CONFIG_DIR',
      'HOME',
      'PATH',
      'XDG_CONFIG_HOME',
    ])
    assert.deepEqual(Object.keys(ghEnv({ A: '1', HOME: 'h' })).includes('A'), false)
  })

  it('passes an underscore login as one --user= argument', async () => {
    const processes = fakeGh([ran({})])
    await pinnedTo(processes, { account: () => 'octo_owner' }).get()
    assert.deepEqual(processes.calls[0]?.args.slice(-1), ['--user=octo_owner'])
  })

  it('leaves GH_TOKEN and GITHUB_TOKEN out of the environment, so the pin comes from the stored login', async () => {
    const processes = fakeGh([ran({})])
    await pinnedTo(processes, { env: { ...env, GH_TOKEN: 'a', GITHUB_TOKEN: 'b' } }).get()
    const seen = processes.calls[0]?.env as Record<string, string | undefined>
    assert.equal('GH_TOKEN' in seen, false)
    assert.equal('GITHUB_TOKEN' in seen, false)
    assert.equal(seen['PATH'], '/usr/bin')
  })

  it('never passes GH_HOST on, so an Enterprise host cannot receive the request for github.com', async () => {
    const processes = fakeGh([ran({})])
    const hosted = {
      ...env,
      GH_HOST: 'github.enterprise.example',
      GH_CONFIG_DIR: '/home/riley/.gh',
    }
    await pinnedTo(processes, { env: hosted }).get()
    const passed = processes.calls[0]?.env as Record<string, string | undefined>
    assert.equal('GH_HOST' in passed, false)
    assert.equal(passed['GH_CONFIG_DIR'], '/home/riley/.gh')
  })

  it('keeps the token for ten minutes, asks again after, and again after being told it is no good', async () => {
    const processes = fakeGh([ran({})])
    const clock = fixedClock(0)
    const tokens = pinnedTo(processes, { clock })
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
    const tokens = pinnedTo(processes)
    await Promise.all([tokens.get(), tokens.get(), tokens.get()])
    assert.equal(processes.calls.length, 1)
  })

  it('asks again, for the new account, when the pin changes, though a token is cached', async () => {
    const processes = fakeGh([ran({})])
    let account: string | null = 'octo-owner'
    const tokens = pinnedTo(processes, { account: () => account })
    await tokens.get()
    await tokens.get()
    assert.equal(processes.calls.length, 1)
    account = 'other-owner'
    await tokens.get()
    assert.equal(processes.calls.length, 2)
    assert.ok(processes.calls[1]?.args.includes('--user=other-owner'))
  })

  it('gives no token, and runs nothing, until an account is pinned', async () => {
    const processes = fakeGh([ran({})])
    const tokens = pinnedTo(processes, { account: () => null })
    await assert.rejects(
      tokens.get(),
      (error: unknown) =>
        error instanceof TokenUnavailableError &&
        error.account === true &&
        error.message === NO_ACCOUNT_SENTENCE,
    )
    assert.equal(processes.calls.length, 0)
  })

  const failed = (stderr: string, code = 1): Ran =>
    ran({ exit: { code, signal: null }, stdout: '', stderr })

  const startFailures: [string, Ran | Error, RegExp][] = [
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
      'gh takes too long',
      ran({ timedOut: true, exit: { code: null, signal: 'SIGTERM' }, stdout: '' }),
      /too long/,
    ],
    ['gh prints a line of prose', ran({ stdout: 'not a token at all\n' }), /not a token/],
    ['gh prints a token with a newline inside', ran({ stdout: 'abc\ndef' }), /not a token/],
  ]
  for (const [name, reply, message] of startFailures) {
    it(`fails with a typed error when ${name}`, async () => {
      const tokens = pinnedTo(fakeGh([reply]))
      await assert.rejects(
        tokens.get(),
        (error: unknown) => error instanceof TokenUnavailableError && message.test(error.message),
      )
    })
  }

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
      const tokens = pinnedTo(fakeGh([reply]))
      await assert.rejects(tokens.get(), (error: unknown) => {
        assert.ok(error instanceof TokenUnavailableError)
        assert.equal(error.account, true)
        assert.equal(error.message, sentence)
        assert.equal(error.message.includes(stderrWord), false)
        return true
      })
    })
  }

  it('never puts the token in a sentence, even if gh echoes it on stderr', async () => {
    const tokens = pinnedTo(fakeGh([failed(`failed with ${SECRET}`)]))
    await assert.rejects(tokens.get(), (error: unknown) => {
      assert.ok(error instanceof TokenUnavailableError)
      assert.equal(JSON.stringify([error.message, error.stack]).includes(SECRET), false)
      return true
    })
  })
})
