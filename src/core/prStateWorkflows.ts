// The workflows half of the state reader's input (prState.ts): what a `workflows` rule requires, the
// runs on the head, and where each required file stands. Only a run GitHub started for a rule counts.
// Such a run's `workflow_url` is `.../repos/{repo}/actions/required_workflows/{workflow_id}`; a run of a
// file the repository holds itself is under `.../actions/workflows/{id}`, so a file with the same path
// on the author's branch never stands in for the required one. GitHub writes that address, not the author.

import { arr, bad, obj } from './github-parse.js'
import { isRecord, wholeNumber } from './jsonShape.js'
import { RUNNING_WORDS } from './prStateChecks.js'
import type { JsonObject } from './jsonShape.js'

/** One file a rule requires: its path in the repository that holds it. */
export type RequiredWorkflow = { path: string; repositoryId: number }

/** The events GitHub documents for a required workflow on a pull request (`merge_group` runs on another commit). */
const PULL_EVENTS: readonly string[] = ['pull_request', 'pull_request_target']
const NOT_PASSED: readonly string[] = [
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
  'stale',
]

/**
 * The files of one `workflows` rule; null when its list is missing, empty or has an entry that names no
 * path or repository.
 */
export function parseRequiredWorkflows(params: JsonObject | null): RequiredWorkflow[] | null {
  const list = params?.['workflows']
  if (!Array.isArray(list) || list.length === 0) return null
  const out: RequiredWorkflow[] = []
  for (const entry of list as unknown[]) {
    if (!isRecord(entry)) return null
    const path = entry['path']
    const repositoryId = wholeNumber(entry['repository_id'], 1)
    if (typeof path !== 'string' || path === '' || repositoryId === null) return null
    out.push({ path, repositoryId })
  }
  return out
}

/** One run on the head, as far as the rule needs it. */
export type WorkflowRun = {
  id: number
  workflowId: number
  path: string
  url: string
  event: string
  headSha: string
  status: unknown
  conclusion: unknown
}

/** A run's path may name the ref the file was read at (`file.yml@ref`). */
const bare = (path: string): string => path.split('@', 1)[0] ?? path

function parseRun(value: unknown): WorkflowRun | null {
  if (!isRecord(value)) return null
  const id = wholeNumber(value['id'], 1)
  const workflowId = wholeNumber(value['workflow_id'], 1)
  const { path, workflow_url: url, event, head_sha: headSha } = value
  if (id === null || workflowId === null) return null
  if (typeof path !== 'string' || typeof url !== 'string') return null
  if (typeof event !== 'string' || typeof headSha !== 'string') return null
  const { status, conclusion } = value
  return { id, workflowId, path: bare(path), url, event, headSha, status, conclusion }
}

/** One page of the runs; null stands for an entry that cannot be read. A page with no count is `bad_response`. */
export function parseWorkflowRunsPage(json: unknown): {
  items: (WorkflowRun | null)[]
  total: number
} {
  const body = obj(json, 'workflow runs')
  const total = wholeNumber(body['total_count'])
  if (total === null) bad('workflow_runs.total_count')
  return { items: arr(body['workflow_runs'], 'workflow_runs').map(parseRun), total }
}

/** The runs on the head when every one was read; else why they were not. */
export type WorkflowRuns = readonly WorkflowRun[] | 'unreadable' | 'too_many'

/** Why a required workflow holds an approval, and the file's name when it is made of plain characters. */
export type WorkflowHold = {
  why: 'not_passed' | 'not_reported' | 'unreadable' | 'too_many' | 'skipped' | 'neutral'
  name: string | null
}

export type WorkflowsState = { hold: WorkflowHold | null; running: boolean }

const PLAIN_NAME = /^[A-Za-z0-9._-]{1,100}$/

/** The file name of a workflow path, or null when it holds anything a sentence should not repeat. */
export function workflowFileName(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return PLAIN_NAME.test(name) ? name : null
}

type Standing = 'passed' | 'running' | WorkflowHold['why']

function standingOf(
  path: string,
  runs: readonly WorkflowRun[],
  repo: string,
  head: string,
): Standing {
  const address = `/repos/${repo}/actions/required_workflows/`.toLowerCase()
  const mine = runs.filter(
    (run) =>
      run.path === path &&
      run.headSha === head &&
      PULL_EVENTS.includes(run.event) &&
      run.url.toLowerCase().endsWith(`${address}${run.workflowId}`),
  )
  // two rules' files of one path cannot be told apart by anything a run says
  if (new Set(mine.map((run) => run.workflowId)).size > 1) return 'unreadable'
  const newest = mine.sort((a, b) => b.id - a.id)[0]
  if (newest === undefined) return 'not_reported'
  const { status, conclusion } = newest
  if (status !== 'completed') {
    return typeof status === 'string' && RUNNING_WORDS.includes(status) ? 'running' : 'unreadable'
  }
  // GitHub documents both as passing for required status checks, not for this rule, so neither counts
  if (conclusion === 'success') return 'passed'
  if (conclusion === 'skipped' || conclusion === 'neutral') return conclusion
  return typeof conclusion === 'string' && NOT_PASSED.includes(conclusion)
    ? 'not_passed'
    : 'unreadable'
}

/** The holds in the order one is named: what the author can fix comes first. */
const HOLDS: readonly WorkflowHold['why'][] = [
  'not_passed',
  'not_reported',
  'unreadable',
  'too_many',
  'skipped',
  'neutral',
]

/** Where the required files stand together on the head: all must have passed. */
export function evaluateWorkflows(
  required: readonly RequiredWorkflow[],
  runs: WorkflowRuns,
  repo: string,
  head: string,
): WorkflowsState {
  const stands = required.map((workflow) => ({
    name: workflowFileName(workflow.path),
    standing: typeof runs === 'string' ? runs : standingOf(workflow.path, runs, repo, head),
  }))
  const running = stands.some((s) => s.standing === 'running')
  for (const why of HOLDS) {
    const held = stands.find((s) => s.standing === why)
    if (held !== undefined) return { hold: { why, name: held.name }, running }
  }
  return { hold: null, running }
}
