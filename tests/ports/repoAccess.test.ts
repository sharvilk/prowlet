import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ProcessPort } from '../../src/core/ports.js'
import { DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import { createRepoAccess } from '../../src/ports/repoAccess.js'

const HEX = 'a'.repeat(40)

describe('the repository access checks its own inputs', () => {
  it('refuses a commit id that is not 40 hex digits and a number that is not a positive integer, starting nothing', async () => {
    let started = 0
    const processes: ProcessPort = {
      run() {
        started += 1
        throw new Error('nothing may be started')
      },
    }
    const access = createRepoAccess({
      processes,
      programs: { find: async () => '/usr/bin/gh' },
      env: { PATH: '/usr/bin' },
      clonesDir: '/nonexistent/clones',
      maxClonesBytes: null,
      timeouts: DEFAULT_TIMEOUTS,
      account: () => 'octocat',
    })
    const bad = [
      { headSha: '--upload-pack=x', baseSha: HEX, number: 1 },
      { headSha: HEX, baseSha: '--upload-pack=x', number: 1 },
      { headSha: HEX.toUpperCase(), baseSha: HEX, number: 1 },
      { headSha: HEX, baseSha: HEX, number: 0 },
      { headSha: HEX, baseSha: HEX, number: 1.5 },
      { headSha: HEX, baseSha: HEX, number: -2 },
    ]
    for (const pull of bad) {
      const result = await access.prepare({ owner: 'acme', name: 'api', ...pull })
      assert.equal(result.ok, false)
      if (!result.ok) assert.equal(result.failure.kind, 'refused')
    }
    assert.equal(started, 0)
  })
})

describe('two reviews of one repository', () => {
  it('fetch into one ref of a clone one at a time, and other refs and clones do not wait', async () => {
    const open = new Map<string, () => void>()
    let most = 0
    const processes: ProcessPort = {
      run(_file, args) {
        const dir = args.find((arg) => arg.startsWith('/nonexistent/')) ?? ''
        const ran = {
          exit: { code: 0, signal: null },
          stdout: '',
          stderr: '',
          timedOut: false,
          aborted: false,
          killed: false,
          truncated: false,
        }
        if (!args.includes('fetch')) return Promise.resolve(ran)
        const key = `${dir} ${String(args.find((arg) => arg.includes(':refs/')))}`
        return new Promise((resolve) => {
          open.set(key, () => {
            open.delete(key)
            resolve(ran)
          })
          most = Math.max(most, open.size)
        })
      },
    }
    const access = createRepoAccess({
      processes,
      programs: { find: async () => '/usr/bin/gh' },
      env: { PATH: '/usr/bin' },
      clonesDir: '/nonexistent/clones',
      maxClonesBytes: null,
      timeouts: DEFAULT_TIMEOUTS,
      account: () => 'octocat',
    })
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
    const all = [
      access.fetchInto('/nonexistent/a.git', '+one:refs/x/tip'),
      access.fetchInto('/nonexistent/a.git', '+two:refs/x/tip'),
      access.fetchInto('/nonexistent/a.git', '+three:refs/x/other'),
      access.fetchInto('/nonexistent/b.git', '+four:refs/x/tip'),
    ]
    const running = () => [...open.keys()].map((key) => key.split(' ')[1]?.split(':')[0]).sort()
    await settle()
    assert.deepEqual(running(), ['+four', '+one', '+three'])
    for (const end of [...open.values()]) end()
    await settle()
    assert.deepEqual(running(), ['+two'])
    for (const end of [...open.values()]) end()
    await Promise.all(all)
    assert.equal(most, 3)
  })
})
