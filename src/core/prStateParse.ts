// Parsers for the pull request state reader (prState.ts). Each takes GitHub's JSON and returns only
// closed values or plain facts; a value outside the sets it knows becomes an `unknown` outcome and a
// shape that is wrong becomes `bad_response`, so nothing is guessed. No text from GitHub is kept
// except the names of checks and contexts, which are only compared and never shown.

import { GithubError } from './github-errors.js'
import { MAX_BASE_REF_CHARS, arr, bad, bool, obj, str } from './github-parse.js'

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export type Mergeable = true | false | null | 'invalid'

export type PullMergeFacts = {
  headSha: string
  baseRef: string
  state: 'open' | 'closed' | 'unknown'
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

function hasControl(text: string): boolean {
  return [...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
}

export function parsePullMergeFacts(json: unknown): PullMergeFacts {
  const pull = obj(json, 'pull')
  const head = obj(pull['head'], 'pull.head')
  const base = obj(pull['base'], 'pull.base')
  const headSha = str(head, 'sha', 'pull.head').toLowerCase()
  if (!SHA.test(headSha)) bad('pull.head.sha')
  const baseRef = str(base, 'ref', 'pull.base')
  if (baseRef.length > MAX_BASE_REF_CHARS || hasControl(baseRef)) bad('pull.base.ref')
  const rawState = pull['state']
  const mergeable = pull['mergeable']
  const rawMergeState = pull['mergeable_state']
  return {
    headSha,
    baseRef,
    state: rawState === 'open' || rawState === 'closed' ? rawState : 'unknown',
    draft: bool(pull, 'draft', 'pull'),
    mergeable:
      mergeable === true || mergeable === false || mergeable === null ? mergeable : 'invalid',
    mergeableState: (MERGEABLE_STATES as readonly unknown[]).includes(rawMergeState)
      ? (rawMergeState as MergeableState)
      : null,
  }
}

/** What one check run or commit status says, by name. */
export type Outcome = 'ok' | 'fail' | 'running' | 'unknown'
export type CheckEntry = { name: string; id: number; outcome: Outcome }

const RUNNING_STATUSES: readonly string[] = [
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
  return typeof status === 'string' && RUNNING_STATUSES.includes(status) ? 'running' : 'unknown'
}

export function commitStatusOutcome(state: unknown): Outcome {
  if (state === 'success') return 'ok'
  if (state === 'failure' || state === 'error') return 'fail'
  return state === 'pending' ? 'running' : 'unknown'
}

function entries(
  list: unknown[],
  nameKey: string,
  outcomeOf: (item: Record<string, unknown>) => Outcome,
): CheckEntry[] {
  return list.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      return { name: `\u0000malformed ${index}`, id: -1, outcome: 'unknown' as const }
    const o = item as Record<string, unknown>
    const name = o[nameKey]
    const id = o['id']
    if (typeof name !== 'string' || name === '')
      return { name: `\u0000malformed ${index}`, id: -1, outcome: 'unknown' as const }
    return {
      name,
      id: typeof id === 'number' && Number.isSafeInteger(id) ? id : -1,
      outcome: outcomeOf(o),
    }
  })
}

/** One page of `check-runs`. */
export function parseCheckRunsPage(json: unknown): CheckEntry[] {
  return entries(arr(obj(json, 'check runs')['check_runs'], 'check_runs'), 'name', (o) =>
    checkRunOutcome(o['status'], o['conclusion']),
  )
}

/** One page of the combined status. */
export function parseStatusesPage(json: unknown): CheckEntry[] {
  return entries(arr(obj(json, 'status')['statuses'], 'statuses'), 'context', (o) =>
    commitStatusOutcome(o['state']),
  )
}

/** The newest entry for each name: the highest id, and the later one in the list on a tie. */
export function latestByName(all: readonly CheckEntry[]): CheckEntry[] {
  const latest = new Map<string, CheckEntry>()
  for (const entry of all) {
    const seen = latest.get(entry.name)
    if (seen === undefined || entry.id >= seen.id) latest.set(entry.name, entry)
  }
  return [...latest.values()]
}

/** What the branch rules say, with `null` where a value was missing or the wrong type. */
export type RulesFacts = {
  /** Required contexts across every `required_status_checks` rule. */
  requiredContexts: string[]
  /** A `required_status_checks` rule whose list could not be read: the required set is unknown. */
  requiredMalformed: boolean
  strictPolicy: boolean
  /** One entry per `pull_request` rule. */
  pullRequestRules: { dismissStale: boolean | null; lastPush: boolean | null }[]
}

const optionalBool = (o: Record<string, unknown>, key: string): boolean | null =>
  typeof o[key] === 'boolean' ? (o[key] as boolean) : null

export function parseRules(json: unknown): RulesFacts {
  const facts: RulesFacts = {
    requiredContexts: [],
    requiredMalformed: false,
    strictPolicy: false,
    pullRequestRules: [],
  }
  for (const item of arr(json, 'rules')) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) bad('rules[]')
    const rule = item as Record<string, unknown>
    const params =
      typeof rule['parameters'] === 'object' &&
      rule['parameters'] !== null &&
      !Array.isArray(rule['parameters'])
        ? (rule['parameters'] as Record<string, unknown>)
        : null
    if (rule['type'] === 'required_status_checks') {
      const list = params?.['required_status_checks']
      if (!Array.isArray(list)) {
        facts.requiredMalformed = true
        continue
      }
      for (const check of list) {
        const context =
          typeof check === 'object' && check !== null
            ? (check as Record<string, unknown>)['context']
            : undefined
        if (typeof context === 'string' && context !== '') facts.requiredContexts.push(context)
        else facts.requiredMalformed = true
      }
      if (params?.['strict_required_status_checks_policy'] === true) facts.strictPolicy = true
    } else if (rule['type'] === 'pull_request') {
      facts.pullRequestRules.push({
        dismissStale:
          params === null ? null : optionalBool(params, 'dismiss_stale_reviews_on_push'),
        lastPush: params === null ? null : optionalBool(params, 'require_last_push_approval'),
      })
    }
  }
  return facts
}

/** What classic branch protection says (a 200 answer). */
export type ClassicFacts = {
  requiredContexts: string[]
  requiredMalformed: boolean
  strict: boolean
  /** Null when the protection has no pull request review requirement. */
  reviews: { dismissStale: boolean | null; lastPush: boolean | null } | null
}

export function parseClassicProtection(json: unknown): ClassicFacts {
  const protection = obj(json, 'protection')
  const facts: ClassicFacts = {
    requiredContexts: [],
    requiredMalformed: false,
    strict: false,
    reviews: null,
  }
  const checks = protection['required_status_checks']
  if (checks !== undefined && checks !== null) {
    if (typeof checks !== 'object' || Array.isArray(checks)) facts.requiredMalformed = true
    else {
      const c = checks as Record<string, unknown>
      if (c['strict'] === true) facts.strict = true
      const contexts = c['contexts']
      if (Array.isArray(contexts) && contexts.every((x) => typeof x === 'string'))
        facts.requiredContexts.push(...(contexts as string[]))
      else if (contexts !== undefined) facts.requiredMalformed = true
      if (Array.isArray(c['checks'])) {
        for (const check of c['checks']) {
          const context =
            typeof check === 'object' && check !== null
              ? (check as Record<string, unknown>)['context']
              : undefined
          if (typeof context === 'string' && context !== '') facts.requiredContexts.push(context)
          else facts.requiredMalformed = true
        }
      }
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

/** True when a team is among the requested reviewers; null when the answer is not the expected shape. */
export function parseTeamRequested(json: unknown): boolean | null {
  try {
    const teams = arr(obj(json, 'requested reviewers')['teams'], 'teams')
    return teams.some(
      (t) =>
        typeof t === 'object' &&
        t !== null &&
        typeof (t as Record<string, unknown>)['slug'] === 'string' &&
        (t as Record<string, unknown>)['slug'] !== '',
    )
  } catch (error) {
    if (error instanceof GithubError) return null
    throw error
  }
}
