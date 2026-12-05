/**
 * Check that the `release` environment really is the gate the release workflow assumes.
 *
 * A workflow that says `environment: release` proves nothing when that environment was never configured: GitHub
 * creates a missing environment on first use, with no reviewer and no branch rule, and the job runs straight
 * through. The release workflow runs this in a job the publish job needs, so a publish cannot start unless the
 * environment holds, at that moment:
 *
 *   - a required-reviewers rule whose only reviewer is the repository owner, a user (no second user, no team),
 *   - "Prevent self-review" off, so a solo release can be approved,
 *   - admins unable to bypass the rules,
 *   - deployments limited to custom policies (not "protected branches"),
 *   - exactly one policy: the tag pattern `v*.*.*`.
 *
 * `checkReleaseGate` is pure: it takes the two parsed API responses and the owner login and returns a list of
 * problems (empty when the gate holds). Anything missing or unexpected is a problem, so a changed API shape fails
 * closed. The command line reads the two responses from the GitHub API.
 *
 * Usage (the workflow sets the environment variables; GITHUB_TOKEN is optional, the repository is public):
 *   RELEASE_GATE_REPO=owner/repo RELEASE_GATE_OWNER=owner node scripts/check-release-gate.mjs
 *
 * Exit codes: 0 the gate holds, 1 at least one problem (one line each), 2 a response could not be read, was not
 * HTTP 200 or was not JSON.
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const ENVIRONMENT = 'release'
export const TAG_PATTERN = 'v*.*.*'

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The problems with the `release` environment, given its two API responses and the owner's login. */
export function checkReleaseGate({ environment, policies, owner }) {
  const problems = []
  if (typeof owner !== 'string' || owner === '') {
    return ['no owner login was given, so the required reviewer cannot be checked']
  }

  if (!isObject(environment) || environment.name !== ENVIRONMENT) {
    problems.push(`the environment "${ENVIRONMENT}" does not exist`)
  } else {
    const rules = Array.isArray(environment.protection_rules) ? environment.protection_rules : []
    const reviewerRules = rules.filter(
      (rule) => isObject(rule) && rule.type === 'required_reviewers',
    )
    if (reviewerRules.length === 0) {
      problems.push(`the environment "${ENVIRONMENT}" has no required reviewers rule`)
    } else {
      const entries = reviewerRules.flatMap((rule) =>
        Array.isArray(rule.reviewers) ? rule.reviewers : [],
      )
      const isOwner = (entry) =>
        isObject(entry) &&
        entry.type === 'User' &&
        isObject(entry.reviewer) &&
        typeof entry.reviewer.login === 'string' &&
        entry.reviewer.login.toLowerCase() === owner.toLowerCase()
      if (!entries.some(isOwner)) {
        problems.push(`the required reviewers do not list the owner ${owner}`)
      } else if (entries.length !== 1) {
        problems.push(
          `the required reviewers must be the owner ${owner} alone, found ${entries.length} reviewers`,
        )
      }
      if (reviewerRules.some((rule) => rule.prevent_self_review !== false)) {
        problems.push(
          'the required reviewers rule prevents self review (prevent_self_review must be false for a solo release)',
        )
      }
    }

    if (environment.can_admins_bypass !== false) {
      problems.push(
        'administrators can bypass the environment rules (can_admins_bypass is not false)',
      )
    }

    const branchPolicy = environment.deployment_branch_policy
    if (
      !isObject(branchPolicy) ||
      Object.keys(branchPolicy).length !== 2 ||
      branchPolicy.protected_branches !== false ||
      branchPolicy.custom_branch_policies !== true
    ) {
      problems.push(
        'deployments are not limited to custom policies ' +
          '(deployment_branch_policy must be protected_branches false, custom_branch_policies true)',
      )
    }
  }

  const list = isObject(policies) ? policies.branch_policies : undefined
  if (!Array.isArray(list)) {
    problems.push('the deployment policies could not be read')
  } else if (list.length !== 1) {
    problems.push(`the environment has ${list.length} deployment policies, expected exactly one`)
  } else {
    const [only] = list
    if (!isObject(only) || only.type !== 'tag') {
      problems.push('the deployment policy is not a tag policy')
    } else if (only.name !== TAG_PATTERN) {
      problems.push(
        `the deployment policy is for the tag pattern "${only.name}", expected "${TAG_PATTERN}"`,
      )
    }
  }
  return problems
}

const API = 'https://api.github.com'

/** One GET: `{ status, body }`, with `body` undefined when the response was not JSON. */
async function get(path, token, fetchImpl) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
  if (token) headers.Authorization = `Bearer ${token}`
  let res = await fetchImpl(`${API}${path}`, { headers })
  // A token without the scope for this endpoint is refused even where an anonymous read works on a public repository.
  if (token && (res.status === 401 || res.status === 403)) {
    delete headers.Authorization
    res = await fetchImpl(`${API}${path}`, { headers })
  }
  let body
  try {
    body = JSON.parse(await res.text())
  } catch {
    body = undefined
  }
  return { status: res.status, body }
}

/** Runs the check; `fetchImpl` and `env` are injectable for tests. Returns the exit code. */
export async function main(env = process.env, fetchImpl = globalThis.fetch) {
  const repo = env.RELEASE_GATE_REPO ?? ''
  const owner = env.RELEASE_GATE_OWNER ?? ''
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[\w.-]+$/.test(owner)) {
    console.error(
      'release-gate: set RELEASE_GATE_REPO (owner/repo) and RELEASE_GATE_OWNER (a login)',
    )
    return 2
  }
  const base = `/repos/${repo}/environments/${ENVIRONMENT}`
  const token = env.GITHUB_TOKEN || undefined
  const responses = []
  for (const path of [base, `${base}/deployment-branch-policies`]) {
    let response
    try {
      response = await get(path, token, fetchImpl)
    } catch (err) {
      console.error(`release-gate: could not fetch ${path}: ${err.message}`)
      return 2
    }
    if (response.status !== 200 || response.body === undefined) {
      console.error(
        `release-gate: ${path} answered HTTP ${response.status}` +
          `${response.body === undefined ? ' with a body that is not JSON' : ''}`,
      )
      return 2
    }
    responses.push(response.body)
  }
  const problems = checkReleaseGate({ environment: responses[0], policies: responses[1], owner })
  for (const problem of problems) console.error(`release-gate: ${problem}`)
  if (problems.length === 0)
    console.log(`release-gate: the "${ENVIRONMENT}" environment is configured as expected`)
  return problems.length === 0 ? 0 : 1
}

/** True when this file is the program being run; real paths, so a symlinked path to it still counts. */
function runAsScript() {
  return (
    process.argv[1] !== undefined &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  )
}

if (runAsScript()) {
  process.exit(await main())
}
