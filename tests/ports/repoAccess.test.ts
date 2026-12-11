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
