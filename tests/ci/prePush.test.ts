// .githooks/pre-push, run by a real `git push`: off unless the clone turns it on, then a branch of origin takes only a
// commit whose checks GitHub says passed. With it, scripts/setup.sh and the one rule for "passed".

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { nodeProcesses } from '../../src/ports/process.js'
import { fixture, rig, ROOT, type Rig } from './tryFirstRig.js'

let r: Rig
let head = ''
beforeEach(async () => {
  r = await rig()
  head = await r.git('rev-parse', 'HEAD')
})
afterEach(() => r.close())

const hooks = (): Promise<string> => r.git('config', 'core.hooksPath', join(ROOT, '.githooks'))
const on = async (): Promise<void> => {
  await hooks()
  await r.git('config', 'prowlet.tryFirst', 'true')
}

describe('.githooks/pre-push', () => {
  it('does nothing without the setting, or with it off', async () => {
    await hooks()
    assert.equal((await r.tried('push', 'origin', 'feature/x')).code, 0)
    await r.git('config', 'prowlet.tryFirst', 'false')
    await r.git('push', '-q', 'origin', 'feature/x:other')
    assert.deepEqual(r.calls(), [])
    assert.equal(await r.there('feature/x'), head)
  })

  it('refuses a setting that is neither true nor false', async () => {
    await hooks()
    await r.git('config', 'prowlet.tryFirst', 'perhaps')
    const result = await r.tried('push', 'origin', 'feature/x')
    assert.notEqual(result.code, 0)
    assert.match(result.out, /pre-push: git config prowlet\.tryFirst cannot be read/)
  })

  it('refuses a commit with no checks, or a failed one, and names pnpm push', async () => {
    await on()
    for (const [answer, words] of [
      ['none', /build & test \(node 22\): no run/],
      ['red', /build & test \(node 24\): failure/],
    ] as const) {
      r.play({ checks: [answer] })
      const result = await r.tried('push', 'origin', 'feature/x')
      assert.notEqual(result.code, 0, answer)
      assert.match(result.out, /pre-push: refusing to push \w{9} to feature\/x: CI has not passed/)
      assert.match(result.out, words)
      assert.match(result.out, /pre-push: use pnpm push: /)
      assert.ok(r.calls()[0]?.startsWith(`api repos/acme/api/commits/${head}/check-runs`))
    }
    assert.equal(await r.there('feature/x'), '')
  })

  it('lets through a commit whose checks passed', async () => {
    await on()
    r.play({ checks: ['green'] })
    assert.equal((await r.tried('push', 'origin', 'feature/x')).code, 0)
    assert.equal(await r.there('feature/x'), head)
  })

  it('refuses when GitHub cannot be asked, and says why', async () => {
    await on()
    r.play({ checks: ['down'] })
    const result = await r.tried('push', 'origin', 'feature/x')
    assert.notEqual(result.code, 0)
    assert.match(result.out, /GitHub could not be asked whether CI passed \(gh api failed: error c/)
  })

  it('lets through a trial branch, a tag and a deletion without asking', async () => {
    await r.git('push', '-q', 'origin', 'feature/x:old')
    await on()
    await r.git('tag', 'v1')
    for (const ref of ['HEAD:refs/heads/try/feature/x-abc', 'v1', ':old']) {
      const result = await r.tried('push', 'origin', ref)
      assert.equal(result.code, 0, `${ref}: ${result.out}`)
    }
    assert.deepEqual(r.calls(), [])
  })

  it('refuses the whole push when one of several refs has not passed', async () => {
    await on()
    const main = await r.git('rev-parse', 'main')
    r.play({ checks: ['none'] })
    const refs = ['HEAD:refs/heads/a', 'HEAD:refs/heads/b', 'HEAD:refs/heads/try/c']
    const result = await r.tried('push', 'origin', ...refs, `${main}:refs/heads/d`)
    assert.notEqual(result.code, 0)
    for (const branch of ['a', 'b', 'd'])
      assert.ok(result.out.includes(`to ${branch}: CI`), result.out)
    assert.doesNotMatch(result.out, /to try\/c/)
    assert.equal(r.calls().length, 2, 'each commit is asked about once')
    assert.equal(await r.branches(), 'main')
  })

  it('lets a branch through only under try/, not one that merely starts with try', async () => {
    await on()
    r.play({ checks: ['none'] })
    const result = await r.tried('push', 'origin', 'HEAD:refs/heads/tryout')
    assert.notEqual(result.code, 0, result.out)
    assert.equal(await r.branches(), 'main')
  })

  it('judges every ref, also after one that passed', async () => {
    await on()
    const main = await r.git('rev-parse', 'main')
    r.play({ checks: ['green', 'none'] })
    const result = await r.tried('push', 'origin', 'HEAD:refs/heads/a', `${main}:refs/heads/b`)
    assert.notEqual(result.code, 0, result.out)
    assert.match(result.out, /to b: CI has not passed/)
    assert.doesNotMatch(result.out, /to a: /)
    assert.equal(await r.branches(), 'main')
  })

  it('knows origin in its ssh and its https spelling', async () => {
    r.play({ checks: ['none'] })
    const line = `refs/heads/feature/x ${head} refs/heads/feature/x ${'0'.repeat(40)}\n`
    await r.git('config', '--unset', `url.${r.origin}.insteadOf`)
    for (const [url, code] of [
      ['git@github.com:acme/api.git', 1],
      ['ssh://git@github.com/Acme/api', 1],
      ['https://someone@github.com/acme/api/', 1],
      ['git@github.com:other/api.git', 0],
      ['https://gitlab.com/acme/api.git', 0],
    ] as const) {
      const result = await nodeProcesses.run(
        process.execPath,
        [join(ROOT, 'scripts', 'pre-push.mjs'), url, url],
        { cwd: r.clone, env: r.env, timeoutMs: 20_000, stdin: line },
      )
      assert.equal(result.exit.code, code, `${url}: ${result.stderr}`)
    }
  })

  it('guards origin by its URL too, and leaves another remote alone', async () => {
    await on()
    r.play({ checks: ['none'] })
    const byUrl = await r.tried('push', 'https://github.com/acme/api.git', 'feature/x')
    assert.notEqual(byUrl.code, 0, byUrl.out)
    const fork = join(r.dir, 'fork.git')
    await r.git('init', '-q', '--bare', fork)
    await r.git('remote', 'add', 'fork', fork)
    assert.equal((await r.tried('push', 'fork', 'feature/x')).code, 0)
  })

  it('refuses a line it cannot read', async () => {
    const result = await nodeProcesses.run(
      process.execPath,
      [join(ROOT, 'scripts', 'pre-push.mjs'), 'origin', 'x'],
      { cwd: r.clone, env: r.env, timeoutMs: 20_000, stdin: 'nonsense\n' },
    )
    assert.equal(result.exit.code, 1)
    assert.match(result.stderr, /refusing to push: git gave a line this hook cannot read/)
  })
})

describe('setup.sh', () => {
  const setup = async (...args: string[]): Promise<{ code: number | null; set: string }> => {
    const ran = await nodeProcesses.run('/bin/sh', [join(ROOT, 'scripts', 'setup.sh'), ...args], {
      cwd: r.clone,
      env: r.env,
      timeoutMs: 20_000,
    })
    return { code: ran.exit.code, set: (await r.tried('config', 'prowlet.tryFirst')).out.trim() }
  }

  it('turns the hook on only with --maintainer, and leaves the setting alone without it', async () => {
    assert.deepEqual(await setup(), { code: 0, set: '' })
    assert.deepEqual(await setup('--maintainer'), { code: 0, set: 'true' })
    assert.deepEqual(await setup(), { code: 0, set: 'true' })
    assert.equal((await setup('--other')).code, 2)
  })
})

type Run = {
  name: string
  status: string
  conclusion: string | null
  completed_at: string | null
  app: { slug: string }
}
type Answer = { total_count: number; check_runs: Run[] }

describe('the rule for a passed commit', () => {
  const load = async (): Promise<{
    judgeChecks: (a: unknown) => { passed: boolean; missing: string[] }
    repositoryOf: (url: string) => string | null
    clean: (text: string) => string
  }> => (await import(pathToFileURL(join(ROOT, 'scripts', 'push-lib.mjs')).href)) as never
  const green = (): Answer => JSON.parse(fixture('check-runs-green.json')) as Answer
  const LEAK = 'leak scan (tracked files)'
  /** The green answer with the leak scan's run changed, or with a second run of it. */
  const changed = (over: Partial<Run>, how: 'add' | 'replace' = 'add'): Answer => {
    const answer = green()
    const leak = answer.check_runs.find((c) => c.name === LEAK) as Run
    if (how === 'replace') Object.assign(leak, over)
    else answer.check_runs.push({ ...leak, ...over })
    answer.total_count = answer.check_runs.length
    return answer
  }

  it('takes each check from GitHub Actions, the latest finished run not cancelled or skipped', async () => {
    const { judgeChecks } = await load()
    const missing = (answer: Answer): string[] => judgeChecks(answer).missing
    assert.equal(judgeChecks(green()).passed, true)
    const later = '2027-01-01T00:00:00Z'
    assert.deepEqual(missing(changed({ conclusion: 'failure', completed_at: later })), [
      `${LEAK}: failure`,
    ])
    for (const over of [
      { conclusion: 'cancelled', completed_at: later },
      { conclusion: 'skipped', completed_at: later },
      { status: 'queued', conclusion: null, completed_at: null },
      { conclusion: 'failure', completed_at: '2020-01-01T00:00:00Z' },
    ])
      assert.equal(judgeChecks(changed(over)).passed, true, JSON.stringify(over))
    const running = { status: 'in_progress', conclusion: null }
    assert.deepEqual(missing(changed({ app: { slug: 'another' } }, 'replace')), [`${LEAK}: no run`])
    assert.deepEqual(missing(changed(running, 'replace')), [`${LEAK}: still running`])
    assert.deepEqual(missing(changed({ conclusion: 'neutral' }, 'replace')), [`${LEAK}: neutral`])
  })

  it('reads no pass from an answer it cannot read, or a list with more pages', async () => {
    const { judgeChecks } = await load()
    for (const answer of [
      null,
      {},
      { check_runs: [] },
      { total_count: 1, check_runs: [{}] },
      { ...green(), total_count: 101 },
      changed({ completed_at: null }),
      changed({ completed_at: undefined as never }, 'replace'),
    ])
      assert.throws(() => judgeChecks(answer), /cannot be read/)
  })

  it('takes the password of a URL and the control characters out of what it prints', async () => {
    const { clean } = await load()
    const said = `fatal: \u001b[31mhttps://me:s3cr3t@github.com/a/b\u0007 not found`
    assert.equal(clean(said), 'fatal: https://***@github.com/a/b not found')
  })

  it('knows a github.com repository by its URL, and no other', async () => {
    const { repositoryOf } = await load()
    for (const url of [
      'https://github.com/a/b.git',
      'https://x@github.com/a/b',
      'git@github.com:a/b.git',
      'ssh://git@github.com/a/b',
    ])
      assert.equal(repositoryOf(url), 'a/b', url)
    for (const url of [
      'https://github.com.evil.example/a/b',
      'https://gitlab.com/a/b',
      '/tmp/origin.git',
      'https://github.com/a',
    ])
      assert.equal(repositoryOf(url), null, url)
  })
})
