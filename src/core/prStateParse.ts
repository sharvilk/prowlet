// Parsers for the pull request state reader (prState.ts). Each takes GitHub's JSON and returns only
// closed values or plain facts; a value outside the sets it knows becomes an `unknown` outcome and a
// shape that is wrong becomes `bad_response`, so nothing is guessed. No text from GitHub is kept
// except the names of checks and contexts, which are only compared and never shown.

import { arr, bad, obj, parsePull, str } from './github-parse.js'

export type Mergeable = true | false | null | 'invalid'

export type PullMergeFacts = {
  headSha: string
  baseRef: string
  state: 'open' | 'closed'
  draft: boolean
  mergeable: Mergeable
  /** GitHub's `mergeable_state` when it is one of the known words, else null. */
  mergeableState: MergeableState | null
}

export const MERGEABLE_STATES = [
  'clean',
  'dirty',
  'blocked',
  'behind',
  'unstable',
  'has_hooks',
  'draft',
  'unknown',
] as const
export type MergeableState = (typeof MERGEABLE_STATES)[number]

export function parsePullMergeFacts(json: unknown): PullMergeFacts {
  const pull = parsePull(json)
  const raw = obj(json, 'pull')
  // parsePull cleans control characters out of a branch name; a name that changed is not the branch asked about
  const baseRef = str(obj(raw['base'], 'pull.base'), 'ref', 'pull.base')
  if (baseRef !== pull.baseRef) bad('pull.base.ref')
  const mergeable = raw['mergeable']
  const rawMergeState = raw['mergeable_state']
  return {
    headSha: pull.headSha,
    baseRef: pull.baseRef,
    state: pull.state,
    draft: pull.draft,
    mergeable:
      mergeable === true || mergeable === false || mergeable === null ? mergeable : 'invalid',
    mergeableState: (MERGEABLE_STATES as readonly unknown[]).includes(rawMergeState)
      ? (rawMergeState as MergeableState)
      : null,
  }
}

/** What one check run or commit status says, by name. */
export type Outcome = 'ok' | 'fail' | 'running' | 'unknown'

/**
 * One check run or commit status. `app` is the id of the app that made a check run (null for a
 * status, or a run that names none). An entry whose id is missing or malformed is `unknown` and has
 * no `key`, so the latest-per-name rule never merges it away.
 */
export type CheckEntry = {
  name: string
  app: number | null
  outcome: Outcome
  /** Entries share a key when they are the same job (suite, name and app) or the same status context; null for an entry that must never be merged. */
  key: string | null
  id: number
  /** A check run whose status is `waiting` (a deployment waiting for a person). */
  waiting: boolean
}

export const RUNNING_WORDS: readonly string[] = [
  'queued',
  'in_progress',
  'pending',
  'waiting',
  'requested',
]
const OK_CONCLUSIONS: readonly string[] = ['success', 'skipped', 'neutral']
const FAIL_CONCLUSIONS: readonly string[] = ['failure', 'timed_out', 'cancelled', 'action_required']

export function checkRunOutcome(status: unknown, conclusion: unknown): Outcome {
  if (status === 'completed') {
    if (typeof conclusion !== 'string') return 'unknown'
    if (OK_CONCLUSIONS.includes(conclusion)) return 'ok'
    return FAIL_CONCLUSIONS.includes(conclusion) ? 'fail' : 'unknown'
  }
  return typeof status === 'string' && RUNNING_WORDS.includes(status) ? 'running' : 'unknown'
}

export function commitStatusOutcome(state: unknown): Outcome {
  if (state === 'success') return 'ok'
  if (state === 'failure' || state === 'error') return 'fail'
  return state === 'pending' ? 'running' : 'unknown'
}

const positiveId = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

function entries(
  list: unknown[],
  nameKey: string,
  outcomeOf: (item: Record<string, unknown>) => Outcome,
  appOf: (item: Record<string, unknown>) => number | null,
  keyOf: (item: Record<string, unknown>, name: string, app: number | null) => string | null,
): CheckEntry[] {
  return list.map((item, index) => {
    const malformed = {
      name: `\u0000malformed ${index}`,
      app: null,
      outcome: 'unknown' as const,
      key: null,
      id: -1,
      waiting: false,
    }
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return malformed
    const o = item as Record<string, unknown>
    const name = o[nameKey]
    if (typeof name !== 'string' || name === '') return malformed
    const id = o['id']
    const app = appOf(o)
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0)
      return { name, app, outcome: 'unknown', key: null, id: -1, waiting: false }
    return {
      name,
      app,
      outcome: outcomeOf(o),
      key: keyOf(o, name, app),
      id,
      waiting: o['status'] === 'waiting',
    }
  })
}

/** The entries read of a paged list, and whether the whole list was read. */
export type Listing = { entries: CheckEntry[]; complete: boolean }

export type Page = { entries: CheckEntry[]; total: number | null }

const totalOf = (o: Record<string, unknown>): number | null =>
  typeof o['total_count'] === 'number' &&
  Number.isSafeInteger(o['total_count']) &&
  o['total_count'] >= 0
    ? o['total_count']
    : null

/** One page of `check-runs`. */
export function parseCheckRunsPage(json: unknown): Page {
  const body = obj(json, 'check runs')
  return {
    entries: entries(
      arr(body['check_runs'], 'check_runs'),
      'name',
      (o) => checkRunOutcome(o['status'], o['conclusion']),
      (o) =>
        typeof o['app'] === 'object' && o['app'] !== null
          ? positiveId((o['app'] as Record<string, unknown>)['id'])
          : null,
      // re-runs of a job stay in its suite; a run with no suite id is never merged with another
      (o, name, app) => {
        const suite =
          typeof o['check_suite'] === 'object' && o['check_suite'] !== null
            ? positiveId((o['check_suite'] as Record<string, unknown>)['id'])
            : null
        return suite === null ? null : `${suite}\u0000${name}\u0000${app ?? ''}`
      },
    ),
    total: totalOf(body),
  }
}

/** One page of the combined status. */
export function parseStatusesPage(json: unknown): Page {
  const body = obj(json, 'status')
  return {
    entries: entries(
      arr(body['statuses'], 'statuses'),
      'context',
      (o) => commitStatusOutcome(o['state']),
      () => null,
      (_o, name) => `status\u0000${name}`,
    ),
    total: totalOf(body),
  }
}

/**
 * The newest entry for each job: the highest id, and the later one in the list on a tie. A job is a
 * check run's suite, name and app (re-runs stay in their suite), or a status context. Runs of one
 * name from different suites or apps are separate entries, so a newer success elsewhere never hides
 * a failure; an entry with no key is always kept.
 */
export function latestByName(all: readonly CheckEntry[]): CheckEntry[] {
  const latest = new Map<string, CheckEntry>()
  const kept: CheckEntry[] = []
  for (const entry of all) {
    if (entry.key === null) {
      kept.push(entry)
      continue
    }
    const seen = latest.get(entry.key)
    if (seen === undefined || entry.id >= seen.id) latest.set(entry.key, entry)
  }
  return [...latest.values(), ...kept]
}

/** A required check: the context, and the app that must have made it (null: any run or status). */
export type RequiredCheck = { context: string; appId: number | null }

/** Rule types that gate a merge without naming a context: PRowlet cannot judge them. */
export const MERGE_GATE_RULES: readonly string[] = [
  'workflows',
  'code_scanning',
  'required_deployments',
]

/** What the branch rules say, with `null` where a value was missing or the wrong type. */
export type RulesFacts = {
  required: RequiredCheck[]
  /** A `required_status_checks` rule whose list could not be read: the required set is unknown. */
  requiredMalformed: boolean
  /** True when a rule requires an up-to-date branch; null when a rule's flag is missing or not a boolean. */
  strictPolicy: boolean | null
  /** One entry per `pull_request` rule. */
  pullRequestRules: { dismissStale: boolean | null; lastPush: boolean | null }[]
  /** A rule that gates merging without naming a context is present. */
  mergeGates: boolean
}

const optionalBool = (o: Record<string, unknown>, key: string): boolean | null =>
  typeof o[key] === 'boolean' ? (o[key] as boolean) : null

/** An app id that is absent or null (or -1, classic's "any") is no app; anything else that is not a positive id is malformed. */
function appIdOf(value: unknown): number | null | 'malformed' {
  if (value === undefined || value === null || value === -1) return null
  return positiveId(value) ?? 'malformed'
}

export function parseRules(json: unknown): RulesFacts {
  const facts: RulesFacts = {
    required: [],
    requiredMalformed: false,
    strictPolicy: false,
    pullRequestRules: [],
    mergeGates: false,
  }
  let strictSeen = false
  let strictUnknown = false
  for (const item of arr(json, 'rules')) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) bad('rules[]')
    const rule = item as Record<string, unknown>
    const params =
      typeof rule['parameters'] === 'object' &&
      rule['parameters'] !== null &&
      !Array.isArray(rule['parameters'])
        ? (rule['parameters'] as Record<string, unknown>)
        : null
    if (typeof rule['type'] === 'string' && MERGE_GATE_RULES.includes(rule['type']))
      facts.mergeGates = true
    if (rule['type'] === 'required_status_checks') {
      const list = params?.['required_status_checks']
      if (!Array.isArray(list)) {
        facts.requiredMalformed = true
        continue
      }
      for (const check of list) {
        const o =
          typeof check === 'object' && check !== null ? (check as Record<string, unknown>) : {}
        const appId = appIdOf(o['integration_id'])
        if (typeof o['context'] === 'string' && o['context'] !== '' && appId !== 'malformed')
          facts.required.push({ context: o['context'], appId })
        else facts.requiredMalformed = true
      }
      const strict = params?.['strict_required_status_checks_policy']
      if (strict === true) strictSeen = true
      else if (typeof strict !== 'boolean') strictUnknown = true
    } else if (rule['type'] === 'pull_request') {
      facts.pullRequestRules.push({
        dismissStale:
          params === null ? null : optionalBool(params, 'dismiss_stale_reviews_on_push'),
        lastPush: params === null ? null : optionalBool(params, 'require_last_push_approval'),
      })
    }
  }
  facts.strictPolicy = strictSeen ? true : strictUnknown ? null : false
  return facts
}

/** The `contexts` and `checks` of a classic `required_status_checks` object, as required checks; null when malformed. */
function requiredFromClassic(checks: Record<string, unknown>): RequiredCheck[] | null {
  const out: RequiredCheck[] = []
  const contexts = checks['contexts']
  if (contexts !== undefined) {
    if (!Array.isArray(contexts) || !contexts.every((x) => typeof x === 'string' && x !== ''))
      return null
    out.push(...(contexts as string[]).map((context) => ({ context, appId: null })))
  }
  const list = checks['checks']
  if (list !== undefined) {
    if (!Array.isArray(list)) return null
    for (const check of list) {
      const o =
        typeof check === 'object' && check !== null ? (check as Record<string, unknown>) : {}
      const appId = appIdOf(o['app_id'])
      if (typeof o['context'] !== 'string' || o['context'] === '' || appId === 'malformed')
        return null
      out.push({ context: o['context'], appId })
    }
  }
  return out
}

/** What classic branch protection says (a 200 answer). */
export type ClassicFacts = {
  required: RequiredCheck[]
  requiredMalformed: boolean
  /** Null when `strict` is missing or not a boolean. */
  strict: boolean | null
  /** Null when the protection has no pull request review requirement. */
  reviews: { dismissStale: boolean | null; lastPush: boolean | null } | null
}

export function parseClassicProtection(json: unknown): ClassicFacts {
  const protection = obj(json, 'protection')
  const facts: ClassicFacts = {
    required: [],
    requiredMalformed: false,
    strict: false,
    reviews: null,
  }
  const checks = protection['required_status_checks']
  if (checks !== undefined && checks !== null) {
    if (typeof checks !== 'object' || Array.isArray(checks)) {
      facts.requiredMalformed = true
      facts.strict = null
    } else {
      const c = checks as Record<string, unknown>
      facts.strict = typeof c['strict'] === 'boolean' ? c['strict'] : null
      const required = requiredFromClassic(c)
      if (required === null) facts.requiredMalformed = true
      else facts.required = required
    }
  }
  const reviews = protection['required_pull_request_reviews']
  if (reviews !== undefined && reviews !== null) {
    if (typeof reviews !== 'object' || Array.isArray(reviews)) bad('protection.reviews')
    const r = reviews as Record<string, unknown>
    facts.reviews = {
      dismissStale: optionalBool(r, 'dismiss_stale_reviews'),
      lastPush: optionalBool(r, 'require_last_push_approval'),
    }
  }
  return facts
}

/** What the branch endpoint shows a caller who is not an admin about classic protection. */
export type BranchFacts = {
  /** False when classic protection is not enabled on the branch (it may still be protected by rulesets). */
  enabled: boolean
  required: RequiredCheck[]
}

/**
 * The required checks the branch endpoint (`GET .../branches/{branch}`) shows to a caller who is not
 * an admin: `protection.required_status_checks`, where an enforcement level of `off` means none. It
 * carries no `strict` flag and no review flags. A shape this does not expect (an enabled protection
 * with no required-checks object, a level that is not text, an object with neither list) is
 * `bad_response`, never an empty list.
 */
export function parseBranchRequired(json: unknown): BranchFacts {
  const branch = obj(json, 'branch')
  const protection = branch['protection']
  if (protection === undefined || protection === null) {
    if (branch['protected'] === false) return { enabled: false, required: [] }
    bad('branch.protection')
  }
  const p = obj(protection, 'branch.protection')
  if (p['enabled'] === false) return { enabled: false, required: [] }
  const c = obj(p['required_status_checks'], 'branch.required_status_checks')
  const level = c['enforcement_level']
  if (typeof level !== 'string') bad('branch.required_status_checks.enforcement_level')
  if (level === 'off') return { enabled: true, required: [] }
  if (c['contexts'] === undefined && c['checks'] === undefined) bad('branch.required_status_checks')
  const required = requiredFromClassic(c)
  if (required === null) bad('branch.required_status_checks')
  return { enabled: true, required }
}

/** How many commits the base is ahead of the head, from a compare answer; null when it is not a whole number. */
export function parseBehindBy(json: unknown): number | null {
  const value = obj(json, 'compare')['behind_by']
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}
