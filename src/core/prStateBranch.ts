// The branch half of the state reader's input (prState.ts): what the base branch's rules, its classic
// protection, the branch endpoint and the compare read say. Each parser returns closed values or
// plain facts, with `null` where a value was missing or the wrong type; a shape that is wrong in a
// way that cannot be read as "nothing" is `bad_response`, never an empty list.

import { arr, bad, obj } from './github-parse.js'
import { isRecord, optionalBool, optionalRecord, wholeNumber } from './jsonShape.js'
import type { JsonObject } from './jsonShape.js'
import { parseRequiredWorkflows } from './prStateWorkflows.js'
import type { RequiredWorkflow } from './prStateWorkflows.js'

/** A required check: the context, and the app that must have made it (null: any run or status). */
export type RequiredCheck = { context: string; appId: number | null }

/** The two flags that make an approval go stale; null where a flag is missing or not a boolean. */
export type ApprovalFlags = { dismissStale: boolean | null; lastPush: boolean | null }

/** Rule types that gate a merge without naming a context: PRowlet cannot judge them. */
const MERGE_GATE_RULES: readonly string[] = ['code_scanning', 'required_deployments']

/** What the branch rules say, with `null` where a value was missing or the wrong type. */
export type RulesFacts = {
  required: RequiredCheck[]
  /** A `required_status_checks` rule whose list could not be read: the required set is unknown. */
  requiredMalformed: boolean
  /** True when a rule requires an up-to-date branch; null when a rule's flag is missing or not a boolean. */
  strictPolicy: boolean | null
  /** One entry per `pull_request` rule. */
  pullRequestRules: ApprovalFlags[]
  /** A rule that gates merging in a way PRowlet cannot judge is present. */
  mergeGates: boolean
  /** The files the `workflows` rules require to pass, each once. */
  requiredWorkflows: RequiredWorkflow[]
  /** A `workflows` rule is present, readable or not. */
  requiresWorkflows: boolean
}

/** An app id that is absent or null (or -1, classic's "any") is no app; anything else that is not a positive id is malformed. */
function appIdOf(value: unknown): number | null | 'malformed' {
  if (value === undefined || value === null || value === -1) return null
  return wholeNumber(value, 1) ?? 'malformed'
}

/**
 * A rule whose list cannot be read, or a second repository's file at a path already required (a run does
 * not say whose file it ran), cannot be judged: it gates the merge instead.
 */
function addWorkflows(facts: RulesFacts, params: JsonObject | null): void {
  facts.requiresWorkflows = true
  const listed = parseRequiredWorkflows(params)
  if (listed === null) {
    facts.mergeGates = true
    return
  }
  for (const workflow of listed) {
    const same = facts.requiredWorkflows.find((w) => w.path === workflow.path)
    if (same === undefined) facts.requiredWorkflows.push(workflow)
    else if (same.repositoryId !== workflow.repositoryId) facts.mergeGates = true
  }
}

export function parseRules(json: unknown): RulesFacts {
  const facts: RulesFacts = {
    required: [],
    requiredMalformed: false,
    strictPolicy: false,
    pullRequestRules: [],
    mergeGates: false,
    requiredWorkflows: [],
    requiresWorkflows: false,
  }
  let strictSeen = false
  let strictUnknown = false
  for (const rule of arr(json, 'rules')) {
    if (!isRecord(rule)) bad('rules[]')
    const params = optionalRecord(rule, 'parameters')
    if (typeof rule['type'] === 'string' && MERGE_GATE_RULES.includes(rule['type']))
      facts.mergeGates = true
    if (rule['type'] === 'workflows') addWorkflows(facts, params)
    else if (rule['type'] === 'required_status_checks') {
      const list = params?.['required_status_checks']
      if (!Array.isArray(list)) {
        facts.requiredMalformed = true
        continue
      }
      for (const check of list) {
        const o = isRecord(check) ? check : {}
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
        dismissStale: optionalBool(params, 'dismiss_stale_reviews_on_push'),
        lastPush: optionalBool(params, 'require_last_push_approval'),
      })
    }
  }
  facts.strictPolicy = strictSeen ? true : strictUnknown ? null : false
  return facts
}

/** The `contexts` and `checks` of a classic `required_status_checks` object, as required checks; null when malformed. */
function requiredFromClassic(checks: JsonObject): RequiredCheck[] | null {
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
      const o = isRecord(check) ? check : {}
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
  reviews: ApprovalFlags | null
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
    if (!isRecord(checks)) {
      facts.requiredMalformed = true
      facts.strict = null
    } else {
      facts.strict = optionalBool(checks, 'strict')
      const required = requiredFromClassic(checks)
      if (required === null) facts.requiredMalformed = true
      else facts.required = required
    }
  }
  const reviews = protection['required_pull_request_reviews']
  if (reviews !== undefined && reviews !== null) {
    if (!isRecord(reviews)) bad('protection.reviews')
    facts.reviews = {
      dismissStale: optionalBool(reviews, 'dismiss_stale_reviews'),
      lastPush: optionalBool(reviews, 'require_last_push_approval'),
    }
  }
  return facts
}

/**
 * The required checks the branch endpoint (`GET .../branches/{branch}`) shows to a caller who is not
 * an admin: `protection.required_status_checks`, where an enforcement level of `off` means none. It
 * carries no `strict` flag and no review flags. `not_enabled` means classic protection is not
 * enabled on the branch (it may still be protected by rulesets). A shape this does not expect (an
 * enabled protection with no required-checks object, a level that is not text, an object with
 * neither list) is `bad_response`, never an empty list.
 */
export function parseBranchRequired(json: unknown): RequiredCheck[] | 'not_enabled' {
  const branch = obj(json, 'branch')
  const protection = branch['protection']
  if (protection === undefined || protection === null) {
    if (branch['protected'] === false) return 'not_enabled'
    bad('branch.protection')
  }
  const p = obj(protection, 'branch.protection')
  if (p['enabled'] === false) return 'not_enabled'
  const c = obj(p['required_status_checks'], 'branch.required_status_checks')
  const level = c['enforcement_level']
  if (typeof level !== 'string') bad('branch.required_status_checks.enforcement_level')
  if (level === 'off') return []
  if (c['contexts'] === undefined && c['checks'] === undefined) bad('branch.required_status_checks')
  const required = requiredFromClassic(c)
  if (required === null) bad('branch.required_status_checks')
  return required
}

/** How many commits the base is ahead of the head, from a compare answer; null when it is not a whole number. */
export function parseBehindBy(json: unknown): number | null {
  return wholeNumber(obj(json, 'compare')['behind_by'])
}
