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
  Outcome,
  PullMergeFacts,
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
  staleApprovalRule: StaleApprovalRule
  /** A team is among the requested reviewers; null when that could not be read. */
  teamReviewRequested: boolean | null
}

/** One read that may have failed: the facts, or `null`. */
export type PrStateInputs = {
  pull: PullMergeFacts
  rules: RulesFacts | null
  /** `none`: the branch has no classic protection; `unreadable`: not an admin, or the read failed. */
  classic: ClassicFacts | 'none' | 'unreadable'
  /** The latest check runs on the head; null when a read failed or was cut short. */
  checkRuns: CheckEntry[] | null
  statuses: CheckEntry[] | null
  teamReviewRequested: boolean | null
}

export function classifyConflicts(pull: PullMergeFacts): Conflicts {
  const known = pull.mergeableState
  if (known === null || pull.mergeable === 'invalid') return 'unknown'
  if (known === 'dirty' || pull.mergeable === false) return 'conflicting'
  return pull.mergeable === null ? 'computing' : 'clean'
}

const RANK: Record<Outcome, number> = { ok: 0, running: 1, unknown: 2, fail: 3 }

/** The worst outcome among entries that share a name. */
function worst(entries: readonly CheckEntry[]): Outcome {
  return entries.reduce<Outcome>((w, e) => (RANK[e.outcome] > RANK[w] ? e.outcome : w), 'ok')
}

export function classifyChecks(inputs: PrStateInputs): ChecksState {
  const runs = inputs.checkRuns === null ? null : latestByName(inputs.checkRuns)
  const statuses = inputs.statuses === null ? null : latestByName(inputs.statuses)
  const seen = [...(runs ?? []), ...(statuses ?? [])]
  if (seen.some((e) => e.outcome === 'fail')) return 'failing'
  if (runs === null || statuses === null) return 'unreadable'
  if (seen.some((e) => e.outcome === 'unknown')) return 'unknown'

  const { rules, classic } = inputs
  if (
    rules === null ||
    rules.requiredMalformed ||
    (typeof classic === 'object' && classic.requiredMalformed)
  )
    return 'unreadable'
  const required = new Set([
    ...rules.requiredContexts,
    ...(typeof classic === 'object' ? classic.requiredContexts : []),
  ])
  if (required.size === 0) return 'none_required'
  for (const context of required) {
    const found = seen.filter((e) => e.name === context)
    if (found.length === 0 || worst(found) === 'running') return 'pending'
  }
  return 'passing'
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

export function classifyRequiresUpToDate(
  rules: RulesFacts | null,
  classic: PrStateInputs['classic'],
): RequiresUpToDate {
  if (rules?.strictPolicy === true || (typeof classic === 'object' && classic.strict)) return 'yes'
  return rules === null ? 'unknown' : 'no'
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

/** The lines about a pull request's state for a review's summary: fixed sentences, nothing from GitHub. */
export function renderPrStateLines(state: PrState): string[] {
  const lines: string[] = []
  if (state.state === 'closed') lines.push('Not approvable: this pull request is closed.')
  else if (state.state === 'unknown')
    lines.push('Not approvable: whether this pull request is open could not be read.')
  if (state.draft) lines.push('Not approvable until the pull request is ready for review.')
  if (state.conflicts !== 'clean') lines.push(CONFLICT_LINES[state.conflicts])
  if (state.checks !== 'passing' && state.checks !== 'none_required')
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
