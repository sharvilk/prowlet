// A small GitHub whose pull requests change, a watcher, a head-move pass and a claim, for the tests of what follows a
// review of the owner's own pull request.

import assert from 'node:assert/strict'

import { DEFAULT_RETRIES } from '../src/core/giveUp.js'
import { headMovePass } from '../src/core/headMovePass.js'
import { NO_LIMITS } from '../src/core/limits.js'
import { claimReviewJob, watchOnce } from '../src/core/watcher.js'
import type { WatchDeps } from '../src/core/watcher.js'
import { parseWatchConfig } from '../src/core/watch-scope.js'
import type { WatchConfig } from '../src/core/watch-scope.js'
import type { WatchStore } from '../src/core/watch-ports.js'
import type { ReviewJob } from '../src/core/watch-types.js'
import { fixedClock } from './fakes.js'
import { FakeGithub, json } from './fake-github.js'
import {
  OWNER,
  TEAM_CORE,
  pullJson,
  searchJson,
  sha,
  teamsJson,
  viewerJson,
} from './fixtures/github.js'

export const T0 = Date.parse('2026-11-25T09:00:00Z')
export const MIN = 60_000

export type Pull = {
  number: number
  repo: string
  own: boolean
  head: string
  createdAt: number
  updatedAt: number
  draft: boolean
  labels: string[]
  /** The owner is asked to review it, also when somebody named by `by` opened it. */
  asked?: true
  /** Who opened it, when it is not the account `own` stands for. */
  by?: string
  closed?: boolean
}

export function config(
  own: string | undefined,
  repos: Record<string, object> = { 'acme/api': {} },
): WatchConfig {
  const parsed = parseWatchConfig({
    watch: own === undefined ? {} : { own_pull_requests: own },
    repos,
  })
  assert.ok(parsed.ok, 'the test configuration is valid')
  return parsed.config
}

export function ownRig(store: () => WatchStore) {
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  const pulls = new Map<string, Pull>()
  let heads = 0x100
  const key = (repo: string, number: number): string => `${repo}#${number}`
  const state = {
    watch: config('private'),
    cap: null as number | null,
    onNewCommits: true,
    quietMinutes: 10,
    /** The login `gh` answers with and `[github] account` names. */
    account: OWNER,
  }
  const author = (p: Pull): string => p.by ?? (p.own ? OWNER : 'sam-author')

  gh.on('/user', () => json(200, viewerJson(state.account)))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/notifications?all=true&per_page=1', () =>
    json(200, [], { etag: `W/"${clock.now()}"`, 'x-poll-interval': '60' }),
  )
  gh.on('/notifications?all=true&since=', json(200, []))
  gh.on('/search/issues', (path) => {
    const own = decodeURIComponent(path).includes('author:@me')
    const hits = [...pulls.values()]
      .filter((p) => p.closed !== true && (own ? author(p) === state.account : !p.own))
      .map((p) => ({
        repo: p.repo,
        number: p.number,
        updatedAt: new Date(p.updatedAt).toISOString(),
      }))
    return json(200, searchJson(hits))
  })
  for (const repo of ['acme/api', 'acme/web']) {
    gh.on(`/repos/${repo}$`, json(200, { default_branch: 'main' }))
    gh.on(`/repos/${repo}/contents`, json(404, { message: 'Not Found' }))
    gh.on(`/repos/${repo}/issues/`, json(200, []))
    gh.on(`/repos/${repo}/pulls/`, (path) => {
      if (path.includes('/reviews')) return json(200, [])
      if (path.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
      const p = pulls.get(key(repo, Number(path.split('/').pop())))
      if (p === undefined) return json(404, { message: 'Not Found' })
      return json(200, {
        ...(pullJson({
          repo,
          number: p.number,
          head: p.head,
          draft: p.draft,
          labels: p.labels,
          createdAt: new Date(p.createdAt).toISOString(),
          ...(author(p) === 'sam-author'
            ? {}
            : { author: author(p), ...(p.asked === true ? {} : { users: [] }) }),
        }) as object),
        ...(p.closed === true ? { state: 'closed' } : {}),
      })
    })
  }

  const watchDeps = (): WatchDeps => ({
    http: gh,
    store: store(),
    clock,
    config: state.watch,
    retries: DEFAULT_RETRIES,
    limits: NO_LIMITS,
    schedule: { dailyCap: state.cap, timeZone: 'UTC' },
    account: state.account,
    forgetToken: () => {},
  })

  return {
    gh,
    clock,
    state,
    pulls,
    open(number: number, own: boolean, over: Partial<Pull> = {}): Pull {
      const pull: Pull = {
        number,
        repo: 'acme/api',
        own,
        head: sha(++heads),
        createdAt: clock.now(),
        updatedAt: clock.now(),
        draft: false,
        labels: [],
        ...over,
      }
      pulls.set(key(pull.repo, number), pull)
      return pull
    },
    push(pull: Pull): string {
      pull.head = sha(++heads)
      pull.updatedAt = clock.now()
      return pull.head
    },
    /** Moves the clock on, then one turn of the service without its review: a pass and a head-move pass. */
    async pass(minutes = 6): Promise<void> {
      clock.set(clock.now() + minutes * MIN)
      await watchOnce(watchDeps())
      await headMovePass({
        http: gh,
        store: store(),
        clock,
        dry: false,
        account: state.account,
        limits: NO_LIMITS,
        watch: state.watch,
        onNewCommits: state.onNewCommits,
        quietMinutes: state.quietMinutes,
      })
    },
    claim: (): Promise<ReviewJob | undefined> => claimReviewJob(watchDeps()),
    /** Ends a claimed review as `private` does (nothing on GitHub), or as a posted Comment. */
    finish(job: ReviewJob, posted = false): void {
      store().finish(job.jobId, 'done', clock.now(), 1, false, undefined, {
        kind: posted ? 'posted' : 'needs_you',
        reviewId: posted ? 4000 + job.jobId : null,
        postedHead: job.headSha,
        repositoryId: '5001',
      })
    },
    jobs: (number: number): string[] =>
      store()
        .listJobs()
        .filter((j) => j.number === number)
        .map((j) => `${j.headSha.slice(-3)} ${j.state}`)
        .sort(),
  }
}
export type OwnRig = ReturnType<typeof ownRig>
