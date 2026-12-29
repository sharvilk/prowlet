// What a claim notes with two or more places, when the sweep limit ends it while large pull requests wait.

import assert from 'node:assert/strict'
import { it } from 'node:test'

import { NO_LIMITS } from '../../src/core/limits.js'
import { claimReviewJob } from '../../src/core/watcher.js'
import type { AtOnce } from '../../src/core/watcher.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { json } from '../fake-github.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'
import { T0, put, rig } from '../reviewsAtOnceRig.js'

for (const [name, lines, noted] of [
  ['a pull request that is large', 5000, true],
  ['one that is large no longer', 3, false],
] as const) {
  it(`the claim after the sweep limit notes ${name} as ${noted ? '' : 'not '}the big one`, async () => {
    const store = await openWatchStore(':memory:')
    try {
      put(store, 1)
      store.patchState({ login: OWNER })
      const { gh, deps } = rig(store, { reviewsAtOnce: 2 })
      let reads = 0
      // large when the claim first reads it, and `lines` long at the read after the limit
      gh.on('/repos/acme/api/pulls/1', () =>
        json(200, {
          ...(pullJson({ number: 1, head: sha(1) }) as object),
          additions: ++reads === 1 ? 5000 : lines,
          deletions: 0,
          changed_files: 1,
        }),
      )
      const atOnce: AtOnce = { id: null, held: [], passed: new Set(), resting: new Map() }
      const job = await claimReviewJob(
        {
          ...deps,
          limits: { ...NO_LIMITS, claimSweepJobs: 1 },
          big: { minLines: 1000, minFiles: 100 },
          clock: { now: () => T0 + 1000 },
        },
        false,
        undefined,
        atOnce,
      )
      assert.equal(job?.number, 1)
      assert.equal(atOnce.id !== null, noted)
    } finally {
      store.close()
    }
  })
}
