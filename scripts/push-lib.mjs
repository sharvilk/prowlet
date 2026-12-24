// What `pnpm push` (push.mjs) and the pre-push hook (pre-push.mjs) share: asking git and GitHub, reading GitHub's
// answers, and the one rule for "CI has passed for this commit". An answer that cannot be read is never read as a
// pass: it becomes a CannotAsk.

import { execFile } from 'node:child_process'

/** The checks a commit needs before it goes to a branch. macOS is not one: its workflow runs on main only. */
export const REQUIRED_CHECKS = [
  'build & test (node 22)',
  'build & test (node 24)',
  'leak scan (tracked files)',
]

/** A call to GitHub or origin that takes longer is ended. */
const CALL_LIMIT_MS = 120_000
const MAX_OUTPUT = 256 * 1024 * 1024

/** GitHub or git could not be asked, or answered something that cannot be read. The message never holds a secret. */
export class CannotAsk extends Error {}

/** Text for a terminal: no user and password of a URL, no escape or control characters. */
export const clean = (text) =>
  String(text)
    .replace(/\/\/[^/@\s]+@/g, '//***@')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

const firstLine = (text) => clean(text).trim().split('\n')[0] ?? ''

/**
 * Runs `git` or `gh` with an argument list, no shell, a time limit and an optional abort signal, which ends the
 * program. Resolves with its exit code and output; rejects with CannotAsk when it could not run to an end.
 */
export function run(file, args, { signal, timeoutMs = CALL_LIMIT_MS } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        signal,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr })
        else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr })
        else {
          const why = error.killed ? 'it took too long' : firstLine(error.code ?? error.message)
          reject(new CannotAsk(`${file} ${args[0]} did not finish: ${why}`))
        }
      },
    ).stdin?.end()
  })
}

/** The output of a command that has to succeed. `git push` names the remote before it says why it failed. */
export async function output(file, args, options) {
  const ran = await run(file, args, options)
  if (ran.code !== 0) {
    const why = firstLine(ran.stderr.replace(/^To .*\n/m, '')) || `exit ${ran.code}`
    throw new CannotAsk(`${file} ${args[0]} failed: ${why}`)
  }
  return ran.stdout
}

function parsed(text, what) {
  try {
    return JSON.parse(text)
  } catch {
    throw new CannotAsk(`${what} is not JSON`)
  }
}

/** `owner/name` of a github.com URL, or null. */
export function repositoryOf(url) {
  const match =
    /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    )
  return match ? match[1] : null
}

/**
 * The host and path a remote's URL names, lower case, so the ssh and https spellings of one repository are equal. A
 * URL without a host (a folder) is itself.
 */
export function placeOf(url) {
  const match =
    /^(?:[a-z+]+:\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/|(?:[^/@:]+@)?([^/:]{2,}):)(.*?)(?:\.git)?\/*$/i.exec(
      url.trim(),
    )
  if (!match) return url.trim()
  return `${match[1] ?? match[2]}/${match[3].replace(/^\/+/, '')}`.toLowerCase()
}

/** The GitHub repository `origin` points at: as written in the config, else as git rewrites it. */
export async function originRepository() {
  for (const args of [
    ['config', '--get', 'remote.origin.url'],
    ['remote', 'get-url', 'origin'],
  ]) {
    const repository = repositoryOf((await run('git', args)).stdout)
    if (repository !== null) return repository
  }
  throw new CannotAsk('origin is not a github.com repository')
}

const text = (value) => typeof value === 'string'

/**
 * What GitHub's list of a commit's check runs says: per required check, GitHub Actions' latest finished run that was
 * neither cancelled nor skipped must be a success. `missing` names each check that is not, with what it is instead.
 */
export function judgeChecks(answer) {
  const runs = answer?.check_runs
  const readable =
    Array.isArray(runs) &&
    answer.total_count === runs.length &&
    runs.every(
      (c) =>
        text(c?.name) &&
        text(c.status) &&
        text(c.app?.slug) &&
        // a finished check without its time cannot be put in order
        (c.status !== 'completed' || text(c.completed_at)),
    )
  if (!readable) throw new CannotAsk('the list of check runs cannot be read')
  const missing = []
  for (const name of REQUIRED_CHECKS) {
    const named = runs.filter((c) => c.name === name && c.app.slug === 'github-actions')
    const finished = named
      .filter(
        (c) =>
          c.status === 'completed' && c.conclusion !== 'cancelled' && c.conclusion !== 'skipped',
      )
      .sort((a, b) => a.completed_at.localeCompare(b.completed_at))
    const latest = finished.at(-1)
    if (latest?.conclusion === 'success') continue
    const running = named.some((c) => c.status !== 'completed')
    missing.push(`${name}: ${latest ? latest.conclusion : running ? 'still running' : 'no run'}`)
  }
  return { passed: missing.length === 0, missing }
}

/** Asks GitHub about one commit. A commit GitHub has never seen has no checks. */
export async function checksOf(repository, sha, options) {
  const path = `repos/${repository}/commits/${sha}/check-runs?per_page=100`
  const ran = await run('gh', ['api', path], options)
  if (ran.code !== 0) {
    let body = null
    try {
      body = JSON.parse(ran.stdout)
    } catch {
      // not an answer from GitHub: said below, with what gh wrote
    }
    if (body?.status === '422' && String(body.message).startsWith('No commit found')) {
      return judgeChecks({ total_count: 0, check_runs: [] })
    }
    throw new CannotAsk(`gh api failed: ${firstLine(ran.stderr) || `exit ${ran.code}`}`)
  }
  return judgeChecks(parsed(ran.stdout, 'the list of check runs'))
}

/** The CI runs started by hand or by the robot on `branch` for exactly `sha`, newest first: id and status. */
export async function trialRuns(repository, branch, sha, options) {
  const out = await output(
    'gh',
    [
      ...['run', 'list', '--repo', repository, '--workflow', 'ci.yml', '--branch', branch],
      ...['--event', 'workflow_dispatch', '--limit', '30'],
      ...['--json', 'databaseId,headSha,headBranch,event,status'],
    ],
    options,
  )
  const runs = parsed(out, 'the list of runs')
  if (
    !Array.isArray(runs) ||
    !runs.every(
      (r) => Number.isInteger(r?.databaseId) && [r.headSha, r.headBranch, r.status].every(text),
    )
  ) {
    throw new CannotAsk('the list of runs cannot be read')
  }
  return runs
    .filter((r) => r.headSha === sha && r.headBranch === branch)
    .map((r) => ({ id: r.databaseId, status: r.status }))
}

/** One run with its jobs and their steps. */
export async function viewRun(repository, id, options) {
  const fields = 'status,conclusion,url,jobs'
  const args = ['run', 'view', String(id), '--repo', repository, '--json', fields]
  const view = parsed(await output('gh', args, options), 'the run')
  const readable =
    text(view?.status) &&
    text(view.url) &&
    Array.isArray(view.jobs) &&
    view.jobs.every(
      (j) =>
        text(j?.name) && text(j.status) && Number.isInteger(j.databaseId) && Array.isArray(j.steps),
    )
  if (!readable) throw new CannotAsk('the run cannot be read')
  return view
}

/** The jobs that did not pass. A skipped job is not one. */
export const failedJobs = (view) =>
  view.jobs.filter((j) => j.conclusion !== 'success' && j.conclusion !== 'skipped')

/** GitHub had no runner for any failed job: none ran a step. */
export const neverStarted = (view) => {
  const failed = failedJobs(view)
  return failed.length > 0 && failed.every((j) => j.steps.length === 0)
}

/** The required checks the run did not run to success. */
export const absentChecks = (view) =>
  REQUIRED_CHECKS.filter(
    (name) => !view.jobs.some((j) => j.name === name && j.conclusion === 'success'),
  )

/**
 * The names of the failed tests in a job's log, as `gh run view --log` prints it. Node's test runner writes TAP on
 * Node 22 (a failed suite is left out, only the tests in it are named) and its own list of failing tests at the end
 * on Node 24. A test marked todo or skipped is not a failure. [] when the log names none.
 */
export function failedTests(log) {
  const lines = log.split('\n').map((line) =>
    clean(line)
      .replace(/^[^\t]*\t[^\t]*\t/, '')
      .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''),
  )
  const names = new Set()
  const listed = lines.lastIndexOf('\u2716 failing tests:')
  if (listed >= 0) {
    for (const line of lines.slice(listed + 1)) {
      const match = /^\u2716 (.+?) \([\d.]+ms\)$/.exec(line)
      if (match) names.add(match[1])
    }
  }
  lines.forEach((line, at) => {
    const match = /^\s*not ok \d+ - (.*)$/.exec(line)
    if (!match || / # (TODO|SKIP)\b/i.test(match[1])) return
    for (const next of lines.slice(at + 1)) {
      const detail = next.trim()
      if (detail === "failureType: 'subtestsFailed'") return
      if (detail === '...' || /^(not )?ok \d+ - |^# /.test(detail)) break
    }
    names.add(match[1].replace(/\\#/g, '#'))
  })
  return [...names]
}
