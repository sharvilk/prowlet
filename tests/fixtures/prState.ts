// Synthetic payloads for the pull request state reader, shaped like what GitHub answered on a
// protected repository (every name invented: `acme/api`, `acme/web`, made-up commits and checks).

import type { HttpResponse } from '../../src/core/watch-ports.js'
import { FakeGithub, json } from '../fake-github.js'
import type { Reply } from '../fake-github.js'

export const REPO = 'acme/api'
export const NUMBER = 7
export const HEAD = 'c0ffee'.repeat(6) + 'abcd'
export const PULL_PATH = `/repos/${REPO}/pulls/${NUMBER}$`

export const REQUIRED = ['build / compile', 'build / unit', 'lint / style', 'security / audit']

/** A pull request answer: the fields the reader uses, plus the ones the shared pull parser needs. `head` and `base` merge into the defaults. */
export const pullBody = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const { head, base, ...rest } = over
  return {
    number: NUMBER,
    title: 'Add the retry helper',
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'blocked',
    rebaseable: true,
    created_at: '2026-12-01T10:00:00Z',
    user: { login: 'sam-author', type: 'User' },
    labels: [],
    requested_reviewers: [],
    requested_teams: [{ id: 3, slug: 'platform-reviewers', name: 'Platform reviewers' }],
    head: head === null ? null : { sha: HEAD, ref: 'feature/retry', ...(head as object) },
    base:
      base === null
        ? null
        : {
            ref: 'main',
            sha: 'a'.repeat(40),
            repo: { id: 5001, full_name: REPO },
            ...(base as object),
          },
    ...rest,
  }
}

export const conflictedPull = pullBody({
  mergeable: false,
  mergeable_state: 'dirty',
  rebaseable: false,
})

export const run = (
  name: string,
  status: string,
  conclusion: string | null,
  id: number,
  app?: number,
  suite?: number,
  external?: string,
) => ({
  id,
  name,
  ...(external === undefined ? {} : { external_id: external }),
  status,
  conclusion,
  head_sha: HEAD,
  ...(app === undefined ? {} : { app: { id: app, slug: 'some-app' } }),
  ...(suite === undefined ? {} : { check_suite: { id: suite } }),
})

export const GUARD = '.github/workflows/guard.yml'

/** A `workflows` rule: files of another repository (its id is `repository_id`) that must pass. */
export const workflowsRule = (
  ...paths: (string | { path: string; repository_id: number })[]
): unknown => ({
  type: 'workflows',
  parameters: {
    do_not_enforce_on_create: true,
    workflows: paths.map((p) => ({
      ref: 'refs/heads/main',
      ...(typeof p === 'string' ? { path: p, repository_id: 6001 } : p),
    })),
  },
})

/**
 * A run GitHub started because a rule requires it: its `workflow_url` is under
 * `actions/required_workflows`, which no run of the repository's own files has.
 */
export const requiredRun = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const workflow = typeof over['workflow_id'] === 'number' ? over['workflow_id'] : 77
  return {
    id: 900,
    workflow_id: workflow,
    path: GUARD,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    head_sha: HEAD,
    workflow_url: `https://api.github.com/repos/${REPO}/actions/required_workflows/${workflow}`,
    ...over,
  }
}

/** A run of a workflow file the pull request's own repository holds, whatever its path says. */
export const ownRun = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  requiredRun({
    id: 990,
    workflow_id: 88,
    workflow_url: `https://api.github.com/repos/${REPO}/actions/workflows/88`,
    ...over,
  })

export const workflowRunsBody = (...runs: unknown[]): unknown => ({
  total_count: runs.length,
  workflow_runs: runs,
})

/** Five successful and three skipped runs, none of them one of the required contexts. */
export const observedRuns = {
  total_count: 8,
  check_runs: [
    ...['docs', 'types', 'bundle', 'e2e', 'coverage'].map((n, i) =>
      run(`checks / ${n}`, 'completed', 'success', 100 + i),
    ),
    ...['deploy', 'notify', 'preview'].map((n, i) =>
      run(`optional / ${n}`, 'completed', 'skipped', 200 + i),
    ),
  ],
}

export const status = (context: string, state: string, id: number) => ({
  id,
  context,
  state,
  description: 'x',
})

/** Twelve statuses, four of them the required contexts. */
export const observedStatus = {
  state: 'success',
  total_count: 12,
  statuses: [
    ...REQUIRED.map((c, i) => status(c, 'success', 300 + i)),
    ...Array.from({ length: 8 }, (_, i) => status(`extra / job-${i}`, 'success', 400 + i)),
  ],
}

export const observedRules = [
  { type: 'deletion', ruleset_source_type: 'Repository', ruleset_id: 1 },
  { type: 'non_fast_forward', ruleset_source_type: 'Repository', ruleset_id: 1 },
  {
    type: 'pull_request',
    ruleset_source_type: 'Repository',
    parameters: {
      dismiss_stale_reviews_on_push: false,
      require_code_owner_review: true,
      require_last_push_approval: false,
      required_approving_review_count: 1,
    },
  },
  {
    type: 'required_status_checks',
    ruleset_source_type: 'Repository',
    parameters: {
      required_status_checks: REQUIRED.map((context) => ({ context })),
      strict_required_status_checks_policy: false,
    },
  },
]

export const rulesWith = (
  pullRequest: Record<string, unknown> | null,
  checks: {
    contexts: (string | { context: string; integration_id: number })[]
    strict?: boolean
  } | null,
): unknown[] => [
  ...(pullRequest === null ? [] : [{ type: 'pull_request', parameters: pullRequest }]),
  ...(checks === null
    ? []
    : [
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: checks.contexts.map((c) =>
              typeof c === 'string' ? { context: c } : c,
            ),
            strict_required_status_checks_policy: checks.strict ?? false,
          },
        },
      ]),
]

export const copilotOnlyRules = [{ type: 'copilot_code_review' }]

export const notProtected = json(404, { message: 'Branch not protected' })
export const notAdmin = json(404, { message: 'Not Found' })

export const classicBody = (
  over: {
    dismiss?: boolean
    lastPush?: boolean
    contexts?: string[]
    strict?: boolean
    reviews?: boolean
  } = {},
): unknown => ({
  ...(over.contexts === undefined
    ? {}
    : { required_status_checks: { strict: over.strict ?? false, contexts: over.contexts } }),
  ...(over.reviews === false
    ? {}
    : {
        required_pull_request_reviews: {
          dismiss_stale_reviews: over.dismiss ?? false,
          require_last_push_approval: over.lastPush ?? false,
        },
      }),
})

/** What `GET /branches/{branch}` shows a caller who is not an admin. */
export const branchBody = (
  level: string,
  contexts: string[],
  checks: { context: string; app_id: number | null }[] = contexts.map((context) => ({
    context,
    app_id: null,
  })),
): unknown => ({
  name: 'main',
  protected: true,
  protection: {
    enabled: true,
    required_status_checks: { enforcement_level: level, contexts, checks },
  },
})

/** A branch protected by rulesets only: classic protection is not enabled. */
export const rulesetOnlyBranch = {
  name: 'main',
  protected: true,
  protection: {
    enabled: false,
    required_status_checks: { enforcement_level: 'off', contexts: [], checks: [] },
  },
}

export type Scenario = {
  pull?: Reply
  rules?: Reply
  classic?: Reply
  branch?: Reply
  runs?: Reply
  status?: Reply
  compare?: Reply
  reviews?: Reply
  /** The workflow runs of the head, read only where a rule requires a workflow. */
  workflowRuns?: Reply
  repo?: string
}

const ok = (body: unknown, headers: Record<string, string> = {}): HttpResponse =>
  json(200, body, headers)

/** A scripted GitHub for one pull request; the defaults are the observed protected repository. */
export function scenario(s: Scenario = {}): FakeGithub {
  const repo = s.repo ?? REPO
  const gh = new FakeGithub()
  gh.on(`/repos/${repo}/pulls/${NUMBER}$`, s.pull ?? ok(pullBody()))
  gh.on(`/repos/${repo}/rules/branches/main`, s.rules ?? ok(observedRules))
  gh.on(`/repos/${repo}/branches/main/protection`, s.classic ?? notAdmin)
  gh.on(`/repos/${repo}/branches/main$`, s.branch ?? ok(branchBody('off', [])))
  gh.on(`/repos/${repo}/commits/${HEAD}/check-runs`, s.runs ?? ok(observedRuns))
  gh.on(`/repos/${repo}/commits/${HEAD}/status`, s.status ?? ok(observedStatus))
  gh.on(`/repos/${repo}/pulls/${NUMBER}/reviews`, s.reviews ?? ok([]))
  gh.on(`/repos/${repo}/actions/runs`, s.workflowRuns ?? ok({ total_count: 0, workflow_runs: [] }))
  gh.on(`/repos/${repo}/compare/`, s.compare ?? ok({ behind_by: 0, ahead_by: 2, status: 'ahead' }))
  return gh
}

export { ok }
