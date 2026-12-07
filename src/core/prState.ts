// The pull request state, as closed sets. `readPrState` (prStateReader.ts) gathers what GitHub says
// about one pull request at its current head; `classifyPrState` here turns it into the sets below;
// `renderPrStateLines` writes them as fixed sentences for a review's summary. Anything outside a set
// becomes `unknown` (or `unreadable` when a read failed), which a caller must treat as "not
// approvable". Nothing here reads or sends anything, and no text from GitHub (a check name, a branch
// name) reaches a sentence.
//
//   pull ─────────────► conflicts, behind, draft
//   check runs ───┐
//   commit status ┴───► checks   (against the required contexts of the rules and of classic protection)
//   rules, classic ───► requires_up_to_date, stale-approval rule

import { latestByName } from './prStateParse.js'
import type {
  CheckEntry,
  ClassicFacts,
  Listing,
  Outcome,
  PullMergeFacts,
  RequiredCheck,
  RulesFacts,
} from './prStateParse.js'

export type Conflicts = 'clean' | 'conflicting' | 'computing' | 'unknown'
export type ChecksState =
  'passing' | 'failing' | 'pending' | 'none_required' | 'unreadable' | 'unknown'
export type StaleApprovalRule = 'on' | 'off' | 'unreadable'
export type RequiresUpToDate = 'yes' | 'no' | 'unknown'

export type PrState = {
  headSha: string
  baseRef: string
  state: 'open' | 'closed' | 'unknown'
  draft: boolean
  conflicts: Conflicts
  /** A note only, unless `requiresUpToDate` is `yes`. */
  behind: boolean
  requiresUpToDate: RequiresUpToDate
  checks: ChecksState
  /** The base branch has rules that gate a merge without naming a check (workflows, code scanning, deployments, a merge queue). */
  mergeGates: boolean
  staleApprovalRule: StaleApprovalRule
  /** A team is among the requested reviewers; null when that could not be read. */
  teamReviewRequested: boolean | null
}

/** What was read. Each read that may have failed is `null` or `unreadable`. */
export type PrStateInputs = {
  pull: PullMergeFacts
  rules: RulesFacts | null
  /** `none`: the branch has no classic protection; `unreadable`: not an admin, or the read failed. */
  classic: ClassicFacts | 'none' | 'unreadable'
  /** The required checks the branch endpoint shows a non-admin; read only when classic is unreadable, null when that failed too. */
  branchRequired: RequiredCheck[] | null
  /** The check runs and statuses on the head; `complete` is false when a read failed or was cut short. */
  checkRuns: Listing
  statuses: Listing
  teamReviewRequested: boolean | null
}

export function classifyConflicts(pull: PullMergeFacts): Conflicts {
  const known = pull.mergeableState
  if (known === null || pull.mergeable === 'invalid') return 'unknown'
  if (known === 'dirty' || pull.mergeable === false) return 'conflicting'
  // GitHub says `unknown` while it is still working the answer out
  if (pull.mergeable === null || known === 'unknown') return 'computing'
  return 'clean'
}

const RANK: Record<Outcome, number> = { ok: 0, running: 1, unknown: 2, fail: 3 }

/** The worst outcome among entries. */
function worst(entries: readonly CheckEntry[]): Outcome {
  return entries.reduce<Outcome>((w, e) => (RANK[e.outcome] > RANK[w] ? e.outcome : w), 'ok')
}

type Standing = 'ok' | 'running' | 'missing' | 'unknown'

/**
 * Where one required check stands. With no app named, any run or status with that name counts. With
 * an app named, only a run from that app does: a status, or another app's run, does not satisfy it,
 * and a same-named run that names no app cannot be told apart, so it is `unknown`.
 */
function standing(
  required: RequiredCheck,
  runs: readonly CheckEntry[],
  statuses: readonly CheckEntry[],
): Standing {
  const named = (e: CheckEntry): boolean => e.name === required.context
  if (required.appId === null) {
    const found = [...runs, ...statuses].filter(named)
    if (found.length === 0) return 'missing'
    return worst(found) === 'running' ? 'running' : 'ok'
  }
  const mine = runs.filter((e) => named(e) && e.app === required.appId)
  if (mine.length > 0) return worst(mine) === 'running' ? 'running' : 'ok'
  return runs.some((e) => named(e) && e.app === null) ? 'unknown' : 'missing'
}

export function classifyChecks(inputs: PrStateInputs): ChecksState {
  const runs = latestByName(inputs.checkRuns.entries)
  const statuses = latestByName(inputs.statuses.entries)
  const seen = [...runs, ...statuses]
  if (seen.some((e) => e.outcome === 'fail')) return 'failing'
  if (!inputs.checkRuns.complete || !inputs.statuses.complete) return 'unreadable'
  if (seen.some((e) => e.outcome === 'unknown')) return 'unknown'

  const { rules, classic } = inputs
  if (
    rules === null ||
    rules.requiredMalformed ||
    (typeof classic === 'object' && classic.requiredMalformed)
  )
    return 'unreadable'
  if (rules.mergeGates) return 'unknown'

  const classicRequired =
    typeof classic === 'object' ? classic.required : classic === 'none' ? [] : inputs.branchRequired
  const required = [...rules.required, ...(classicRequired ?? [])]
  const stands = required.map((r) => standing(r, runs, statuses))
  if (stands.includes('unknown')) return 'unknown'
  if (stands.includes('missing') || stands.includes('running')) return 'pending'
  // classic protection could not be read and neither could the branch endpoint: its required checks are not known
  if (classicRequired === null) return 'unreadable'
  return required.length === 0 ? 'none_required' : 'passing'
}

type Say = 'on' | 'off' | 'unreadable'

/** What one set of flags says: on when either is true, off when both are false, else unreadable. */
function flagsSay(flags: { dismissStale: boolean | null; lastPush: boolean | null }): Say {
  if (flags.dismissStale === true || flags.lastPush === true) return 'on'
  return flags.dismissStale === false && flags.lastPush === false ? 'off' : 'unreadable'
}

function combine(says: readonly Say[]): Say {
  if (says.includes('on')) return 'on'
  return says.includes('unreadable') ? 'unreadable' : 'off'
}

/**
 * On when either source dismisses stale approvals or requires approval of the latest push. Off only
 * when both sources were read and neither does: a ruleset that says nothing counts as readable, a
 * classic protection that cannot be read does not.
 */
export function classifyStaleApprovalRule(
  rules: RulesFacts | null,
  classic: PrStateInputs['classic'],
): StaleApprovalRule {
  const fromRules: Say =
    rules === null ? 'unreadable' : combine(rules.pullRequestRules.map(flagsSay))
  const fromClassic: Say =
    classic === 'none'
      ? 'off'
      : classic === 'unreadable'
        ? 'unreadable'
        : classic.reviews === null
          ? 'off'
          : flagsSay(classic.reviews)
  return combine([fromRules, fromClassic])
}

/**
 * `yes` when the rules or readable classic protection require an up-to-date branch. `no` only when
 * both were read and neither does: the branch endpoint a non-admin can read has no such flag, so
 * with classic protection unreadable the answer is `unknown`.
 */
export function classifyRequiresUpToDate(
  rules: RulesFacts | null,
  classic: PrStateInputs['classic'],
): RequiresUpToDate {
  if (rules?.strictPolicy === true || (typeof classic === 'object' && classic.strict)) return 'yes'
  return rules === null || classic === 'unreadable' ? 'unknown' : 'no'
}

export function classifyPrState(inputs: PrStateInputs): PrState {
  const { pull, rules, classic } = inputs
  return {
    headSha: pull.headSha,
    baseRef: pull.baseRef,
    state: pull.state,
    draft: pull.draft,
    conflicts: classifyConflicts(pull),
    behind: pull.mergeableState === 'behind',
    requiresUpToDate: classifyRequiresUpToDate(rules, classic),
    checks: classifyChecks(inputs),
    mergeGates: rules?.mergeGates ?? false,
    staleApprovalRule: classifyStaleApprovalRule(rules, classic),
    teamReviewRequested: inputs.teamReviewRequested,
  }
}

const CONFLICT_LINES: Readonly<Record<Exclude<Conflicts, 'clean'>, string>> = {
  conflicting: 'Not approvable until the merge conflict is fixed.',
  computing:
    'GitHub is still working out whether there is a merge conflict; approval waits for it.',
  unknown: 'Not approvable: whether there is a merge conflict could not be read.',
}

const CHECK_LINES: Readonly<Record<Exclude<ChecksState, 'passing' | 'none_required'>, string>> = {
  failing: 'Not approvable until the checks pass.',
  pending: 'Checks are still running; approval waits for them.',
  unreadable: 'Not approvable: the checks could not be read.',
  unknown: 'Not approvable: a check result was not one PRowlet recognises.',
}

const MERGE_GATE_LINE =
  'Not approvable: the base branch has merge rules (workflows, code scanning, deployments or a merge queue) that PRowlet cannot check.'

/** The lines about a pull request's state for a review's summary: fixed sentences, nothing from GitHub. */
export function renderPrStateLines(state: PrState): string[] {
  const lines: string[] = []
  if (state.state === 'closed') lines.push('Not approvable: this pull request is closed.')
  else if (state.state === 'unknown')
    lines.push('Not approvable: whether this pull request is open could not be read.')
  if (state.draft) lines.push('Not approvable until the pull request is ready for review.')
  if (state.conflicts !== 'clean') lines.push(CONFLICT_LINES[state.conflicts])
  if (state.checks === 'unknown' && state.mergeGates) lines.push(MERGE_GATE_LINE)
  else if (state.checks !== 'passing' && state.checks !== 'none_required')
    lines.push(CHECK_LINES[state.checks])
  if (state.behind) {
    lines.push('The branch is behind its base.')
    if (state.requiresUpToDate === 'yes')
      lines.push('The base requires an up-to-date branch; approval waits for it.')
  }
  if (state.requiresUpToDate === 'unknown')
    lines.push('Whether the base requires an up-to-date branch could not be read.')
  if (state.staleApprovalRule === 'off')
    lines.push('The base branch does not dismiss approvals when new commits are pushed.')
  else if (state.staleApprovalRule === 'unreadable')
    lines.push('Whether the base branch dismisses approvals on new commits could not be read.')
  return lines
}
