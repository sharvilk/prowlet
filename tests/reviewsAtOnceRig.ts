// A queue, a claim and a scheduler over a real database, for the tests of `reviews_at_once`.

import assert from 'node:assert/strict'

import type { EngineFailure } from '../src/core/engineTypes.js'
import { DEFAULT_RETRIES, DEFAULT_TIMEOUTS } from '../src/core/giveUp.js'
import { NO_LIMITS } from '../src/core/limits.js'
import { DEFAULT_SCHEDULE } from '../src/core/scheduler.js'
import type { ScheduleConfig } from '../src/core/scheduler.js'
import type { ClearCheck } from '../src/core/runner.js'
import { createScheduling } from '../src/core/scheduling.js'
import type { WatchDeps } from '../src/core/watcher.js'
import { parseWatchConfig } from '../src/core/watch-scope.js'
import type { NewJob, WatchStore } from '../src/core/watch-ports.js'
import { fixedClock, scriptedRng } from './fakes.js'
import { FakeGithub, json } from './fake-github.js'
import { OWNER, pullJson, sha } from './fixtures/github.js'

export const T0 = Date.parse('2026-11-25T12:00:00Z')

const parsed = parseWatchConfig({
  watch: { own_pull_requests: 'private' },
  repos: { 'acme/api': { first_review_wait_minutes: 0 } },
})
assert.ok(parsed.ok)
const CONFIG = parsed.config

export function put(store: WatchStore, number: number, over: Partial<NewJob> = {}): void {
  store.saveCheck(
    {
      repo: 'acme/api',
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 + number,
      fingerprint: null,
      detail: null,
    },
    {
      repo: 'acme/api',
      number,
      headSha: sha(number),
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 't',
      author: 'sam-author',
      via: 'user',
      state: 'queued',
      source: 'search',
      ...over,
    },
  )
}

export function rig(
  store: WatchStore,
  schedule: Partial<ScheduleConfig> = {},
  check: () => Promise<ClearCheck> = () => Promise.resolve({ kind: 'answered' }),
  held: () => readonly number[] = () => [],
) {
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  const config: ScheduleConfig = { ...DEFAULT_SCHEDULE, timeZone: 'UTC', ...schedule }
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  gh.on('/repos/acme/api/contents', json(404, { message: 'Not Found' }))
  gh.on('/repos/acme/api/pulls/', (path) => {
    const n = Number(path.split('/').pop())
    const job = store.listJobs(['reviewing']).find((j) => j.number === n)
    assert.ok(job)
    return json(200, {
      ...(pullJson({
        number: n,
        head: job.headSha,
        ...(job.author === OWNER ? { author: OWNER, users: [] } : {}),
      }) as object),
      additions: 1,
      deletions: 0,
      changed_files: 1,
    })
  })
  const deps: WatchDeps = {
    http: gh,
    store,
    clock,
    config: CONFIG,
    retries: DEFAULT_RETRIES,
    limits: NO_LIMITS,
    schedule: config,
    account: OWNER,
    forgetToken: () => {},
  }
  const scheduling = createScheduling({
    clock,
    store,
    sessions: { detect: () => Promise.resolve('closed') },
    config,
    watch: CONFIG,
    limits: NO_LIMITS,
    timeouts: DEFAULT_TIMEOUTS,
    retries: DEFAULT_RETRIES,
    rng: scriptedRng(0.5),
    clearCheck: () => check,
    held,
  })
  return { gh, clock, deps, scheduling, config }
}

export const ordinary: EngineFailure = { kind: 'timeout', detail: 'timeout' }
export const throttle: EngineFailure = { kind: 'throttle', detail: 'throttle' }
export const adminPause: EngineFailure = { kind: 'admin-pause', detail: 'admin-pause' }
export const limited: EngineFailure = {
  kind: 'usage-limit',
  detail: 'usage-limit',
  limit: { scope: 'session', reset: null },
}
