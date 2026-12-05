import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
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
