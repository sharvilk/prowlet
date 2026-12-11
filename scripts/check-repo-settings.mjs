/**
 * Read-only check of the GitHub settings the release process depends on. Settings are not files, so nothing in the
 * tree records them; run this at go-public and after each release, with your own `gh` login:
 *
 *   node scripts/check-repo-settings.mjs [owner/repo]        (default: the repository in release-identity.json)
 *
 * It prints `ok` or `MISMATCH` for each item below and changes nothing (every call is a GET through `gh api`,
 * started with an argument array, never through a shell).
 *
 *   repo           public; squash merge only; branches deleted on merge; secret scanning, push protection and
 *                  Dependabot security updates enabled
 *   about          a description and at least one topic
 *   community      README, LICENSE, code of conduct, CONTRIBUTING and a pull request template in the community
 *                  profile; SECURITY.md and a file in .github/ISSUE_TEMPLATE on the default branch (the profile
 *                  does not report either: it leaves out SECURITY.md and has no entry for YAML issue forms)
 *   admins         the owner is the only administrator (needs a gh login with push access to list them)
 *   actions        full-SHA pinning required; read-only workflow token that cannot approve pull requests;
 *                  approval required for every external contributor's workflow run
 *   alerts         Dependabot alerts (vulnerability-alerts answers 204) and private vulnerability reporting on
 *   ruleset main   active on the default branch, no bypass, no deletion or force-push, pull requests squash-only,
 *                  the three required checks (macOS is not one: the release's ci-gate requires it instead)
 *   ruleset tags   active on refs/tags/v*, no creation, update or deletion, bypass for the Admin role alone
 *   environment    the `release` gate, judged by scripts/check-release-gate.mjs
 *
 * `checkSettings` is pure (parsed responses in, one result per item out) so the tests need no network.
 * Exit codes: 0 every item ok, 1 at least one MISMATCH, 2 something could not be read (gh missing or not logged in,
 * a response that is not JSON, an unexpected HTTP status). A read failure wins over a mismatch.
 */
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { checkReleaseGate } from './check-release-gate.mjs'
import { loadIdentity } from './release-identity.mjs'

export const REQUIRED_CHECKS = [
  'build & test (node 22)',
  'build & test (node 24)',
  'leak scan (tracked files)',
]
export const ADMIN_ROLE_ID = 5

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const sameSet = (a, b) =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')

/** Each `[field, expected]` that does not hold, as `field is <actual>, expected <expected>`. */
function differences(object, expectations) {
  const out = []
  for (const [field, expected] of expectations) {
    const actual = field
      .split('.')
      .reduce((value, key) => (isObject(value) ? value[key] : undefined), object)
    if (actual !== expected)
      out.push(`${field} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
  return out
}

function rulesetProblems(set, name, target, include, ruleTypes) {
  const found = (Array.isArray(set) ? set : []).filter((r) => isObject(r) && r.name === name)
  if (found.length !== 1)
    return { problems: [`${found.length} rulesets are named "${name}", expected one`] }
  const ruleset = found[0]
  const problems = differences(ruleset, [
    ['target', target],
    ['enforcement', 'active'],
  ])
  const refs = ruleset.conditions?.ref_name
  if (
    !isObject(refs) ||
    !sameSet(refs.include ?? [null], [include]) ||
    (refs.exclude ?? [null]).length !== 0
  ) {
    problems.push(`conditions must include exactly ${include} and exclude nothing`)
  }
  const rules = Array.isArray(ruleset.rules) ? ruleset.rules.filter(isObject) : []
  if (
    !sameSet(
      rules.map((r) => r.type),
      ruleTypes,
    )
  ) {
    problems.push(
      `rules are [${rules.map((r) => r.type).join(', ')}], expected [${ruleTypes.join(', ')}]`,
    )
  }
  return { ruleset, rules, problems }
}

/** One `{ item, problems }` per checked item; an item is ok when `problems` is empty. */
export function checkSettings({
  repo,
  actions,
  workflow,
  forkApproval,
  alertsStatus,
  reporting,
  rulesets,
  environment,
  policies,
  owner,
  community,
  securityFileStatus,
  issueTemplates,
  admins,
}) {
  const results = []
  const add = (item, problems) => results.push({ item, problems })

  add('repo', [
    ...differences(repo, [
      ['visibility', 'public'],
      ['allow_squash_merge', true],
      ['allow_merge_commit', false],
      ['allow_rebase_merge', false],
      ['delete_branch_on_merge', true],
      ['security_and_analysis.secret_scanning.status', 'enabled'],
      ['security_and_analysis.secret_scanning_push_protection.status', 'enabled'],
      ['security_and_analysis.dependabot_security_updates.status', 'enabled'],
    ]),
  ])
  const about = []
  if (typeof repo?.description !== 'string' || repo.description.trim() === '')
    about.push('the description is empty')
  if (!Array.isArray(repo?.topics) || repo.topics.length === 0) about.push('there are no topics')
  add('about (description and topics)', about)

  const files = community?.files
  const profile = [
    'readme',
    'license',
    'code_of_conduct_file',
    'contributing',
    'pull_request_template',
  ]
    .filter((key) => !isObject(files) || !isObject(files[key]))
    .map((key) => `the community profile has no ${key}`)
  if (securityFileStatus !== 200)
    profile.push(`SECURITY.md is not on the default branch (HTTP ${securityFileStatus})`)
  if (!Array.isArray(issueTemplates) || issueTemplates.length === 0)
    profile.push('.github/ISSUE_TEMPLATE has no files')
  add('community files', profile)

  const logins = Array.isArray(admins) ? admins.map((a) => a?.login) : []
  add(
    'admins',
    logins.length === 1 && String(logins[0]).toLowerCase() === String(owner).toLowerCase()
      ? []
      : [`the administrators are [${logins.join(', ')}], expected only ${owner}`],
  )

  add('actions/permissions', differences(actions, [['sha_pinning_required', true]]))
  add(
    'actions/permissions/workflow',
    differences(workflow, [
      ['default_workflow_permissions', 'read'],
      ['can_approve_pull_request_reviews', false],
    ]),
  )
  add(
    'fork-pr-contributor-approval',
    differences(forkApproval, [['approval_policy', 'all_external_contributors']]),
  )
  add(
    'vulnerability-alerts',
    alertsStatus === 204 ? [] : [`HTTP ${alertsStatus}, expected 204 (enabled)`],
  )
  add('private-vulnerability-reporting', differences(reporting, [['enabled', true]]))

  const main = rulesetProblems(rulesets, 'main', 'branch', '~DEFAULT_BRANCH', [
    'deletion',
    'non_fast_forward',
    'pull_request',
    'required_status_checks',
  ])
  if (main.ruleset) {
    if (!Array.isArray(main.ruleset.bypass_actors) || main.ruleset.bypass_actors.length !== 0) {
      main.problems.push('bypass_actors must be an empty list')
    }
    const pr = main.rules.find((r) => r.type === 'pull_request')
    const methods = pr?.parameters?.allowed_merge_methods
    if (!Array.isArray(methods) || !sameSet(methods, ['squash'])) {
      main.problems.push(
        `pull_request allowed_merge_methods is ${JSON.stringify(methods)}, expected ["squash"]`,
      )
    }
    const checks = main.rules.find((r) => r.type === 'required_status_checks')?.parameters
      ?.required_status_checks
    const contexts = Array.isArray(checks) ? checks.map((c) => c?.context) : []
    if (!sameSet(contexts, REQUIRED_CHECKS)) {
      main.problems.push(
        `required checks are [${contexts.join(', ')}], expected [${REQUIRED_CHECKS.join(', ')}]`,
      )
    }
  }
  add('ruleset "main"', main.problems)

  const tags = rulesetProblems(rulesets, 'release tags', 'tag', 'refs/tags/v*', [
    'creation',
    'update',
    'deletion',
  ])
  if (tags.ruleset) {
    const bypass = tags.ruleset.bypass_actors
    const adminOnly =
      Array.isArray(bypass) &&
      bypass.length === 1 &&
      bypass[0]?.actor_type === 'RepositoryRole' &&
      bypass[0]?.actor_id === ADMIN_ROLE_ID
    if (!adminOnly)
      tags.problems.push(
        `bypass_actors must be exactly the Admin role (RepositoryRole ${ADMIN_ROLE_ID})`,
      )
  }
  add('ruleset "release tags"', tags.problems)

  add('environment "release"', checkReleaseGate({ environment, policies, owner }))
  return results
}

/**
 * Splits the output of `gh api -i` into the HTTP status and the parsed JSON body (undefined when empty or not
 * JSON). Returns null when the text has no status line.
 */
export function parseGhResponse(text) {
  const match = /^HTTP\/[\d.]+ (\d{3})/.exec(text)
  if (!match) return null
  const split = text.search(/\r?\n\r?\n/)
  const raw = split < 0 ? '' : text.slice(split).trim()
  let body
  try {
    body = raw === '' ? undefined : JSON.parse(raw)
  } catch {
    body = undefined
  }
  return { status: Number(match[1]), body }
}

/** One GET through `gh api`, with no shell: `{ status, body }`, or throws with the reason. */
export function ghGet(path) {
  const res = spawnSync('gh', ['api', '-i', path], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (res.error) throw new Error(`could not run gh: ${res.error.message}`)
  const parsed = parseGhResponse(res.stdout ?? '')
  if (!parsed)
    throw new Error(
      `gh api ${path} gave no HTTP response (${(res.stderr ?? '').trim().split('\n')[0]})`,
    )
  return parsed
}

/**
 * Runs the check; `get` is injectable for tests, and `root` is the folder whose release-identity.json names the
 * default repository. Returns the exit code.
 */
export function main(argv = process.argv.slice(2), get = ghGet, root = undefined) {
  let repoName = argv[0]
  if (repoName === undefined) {
    try {
      repoName = loadIdentity(root).repo
    } catch (error) {
      console.error(
        `check-repo-settings: ${error.message}, so there is no default repository; name one: [owner/repo]`,
      )
      return 2
    }
  }
  if (argv.length > 1 || !/^[\w.-]+\/[\w.-]+$/.test(repoName)) {
    console.error('usage: node scripts/check-repo-settings.mjs [owner/repo]')
    return 2
  }
  const base = `/repos/${repoName}`
  const read = (path, { allow = [200], keep = false } = {}) => {
    const response = get(`${base}${path}`)
    if (keep && response.status === 404) return { status: 404, body: undefined }
    if (
      !allow.includes(response.status) ||
      (response.status === 200 && response.body === undefined)
    ) {
      throw new Error(
        `${base}${path} answered HTTP ${response.status}${response.status === 200 ? ' with a body that is not JSON' : ''}`,
      )
    }
    return response
  }
  // Listing collaborators needs push access to the repository; without it GitHub answers 403 or 404, which says
  // nothing about who the administrators are, so it is reported as unreadable rather than guessed.
  const readAdmins = () => {
    const path = '/collaborators?affiliation=all&permission=admin'
    const response = get(`${base}${path}`)
    if (response.status === 403 || response.status === 404) {
      throw new Error(
        `${base}${path} answered HTTP ${response.status}: this gh login cannot list the repository's collaborators (it needs push access)`,
      )
    }
    if (response.status !== 200 || !Array.isArray(response.body)) {
      throw new Error(`${base}${path} answered HTTP ${response.status} without a list`)
    }
    return response.body
  }
  let input
  try {
    const rulesetList = read('/rulesets').body
    if (!Array.isArray(rulesetList)) throw new Error(`${base}/rulesets did not return a list`)
    input = {
      repo: read('').body,
      actions: read('/actions/permissions').body,
      workflow: read('/actions/permissions/workflow').body,
      forkApproval: read('/actions/permissions/fork-pr-contributor-approval').body,
      alertsStatus: read('/vulnerability-alerts', { allow: [204, 404] }).status,
      reporting: read('/private-vulnerability-reporting').body,
      rulesets: rulesetList.map((entry) => read(`/rulesets/${entry.id}`).body),
      environment: read('/environments/release', { keep: true }).body,
      policies: read('/environments/release/deployment-branch-policies', { keep: true }).body,
      owner: repoName.split('/')[0],
      community: read('/community/profile').body,
      securityFileStatus: read('/contents/SECURITY.md', { keep: true }).status,
      issueTemplates: read('/contents/.github/ISSUE_TEMPLATE', { keep: true }).body,
      admins: readAdmins(),
    }
  } catch (err) {
    console.error(`check-repo-settings: ${err.message}`)
    return 2
  }
  let mismatches = 0
  for (const { item, problems } of checkSettings(input)) {
    if (problems.length === 0) {
      console.log(`ok        ${item}`)
      continue
    }
    mismatches += 1
    for (const problem of problems) console.log(`MISMATCH  ${item}: ${problem}`)
  }
  console.log(
    mismatches === 0
      ? 'check-repo-settings: all items ok'
      : `check-repo-settings: ${mismatches} item(s) with a MISMATCH`,
  )
  return mismatches === 0 ? 0 : 1
}

/** True when this file is the program being run; real paths, so a symlinked path to it still counts. */
function runAsScript() {
  return (
    process.argv[1] !== undefined &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  )
}

if (runAsScript()) {
  process.exit(main())
}
