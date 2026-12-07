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

import { latestByName } from './prStateChecks.js'
import type { CheckEntry, Listing, Outcome } from './prStateChecks.js'
import type { ApprovalFlags, ClassicFacts, RequiredCheck, RulesFacts } from './prStateBranch.js'
import type { PullHead, PullMergeFacts } from './prStatePull.js'

export type Conflicts = 'clean' | 'conflicting' | 'computing' | 'unknown'
export type ChecksState =
  'passing' | 'failing' | 'pending' | 'none_required' | 'unreadable' | 'unknown'
export type StaleApprovalRule = 'on' | 'off' | 'unreadable'
export type RequiresUpToDate = 'yes' | 'no' | 'unknown'

export type PrState = PullHead & {
  conflicts: Conflicts
  /**
   * Whether the base has commits the head lacks. A note only when `requiresUpToDate` is `no`; a caller
   * treats `unknown` as not approvable when `requiresUpToDate` is `yes` or `unknown`.
   */
  behind: boolean | 'unknown'
  requiresUpToDate: RequiresUpToDate
  checks: ChecksState
  /**
   * The base branch has rules that gate a merge without naming a check (workflows, code scanning,
   * deployments). False when the rules could not be read: then they are not known, and `checks`
   * says so (`unreadable`) unless a result already failed or was not recognised.
   */
  mergeGates: boolean
  /** A check run, status or required check could not be classified (an unrecognised word, an unnamed app). */
  checkUnclassified: boolean
  staleApprovalRule: StaleApprovalRule
}

/** Classic branch protection as read: its facts, `none` when the branch has none, `unreadable` when not an admin or the read failed. */
export type ClassicProtection = ClassicFacts | 'none' | 'unreadable'

/** What was read. Each read that may have failed is `null` or `unreadable`. */
export type PrStateInputs = {
  pull: PullMergeFacts
  rules: RulesFacts | null
  classic: ClassicProtection
  /** The required checks the branch endpoint shows a non-admin; read only when classic is unreadable, null when that failed too. */
  branchRequired: RequiredCheck[] | null
  /** Commits the base is ahead of the head, from the compare read; null when that read failed. */
  behindBy: number | null
  /** The check runs and statuses on the head; `complete` is false when a read failed or was cut short. */
  checkRuns: Listing
  statuses: Listing
}

function classifyConflicts(pull: PullMergeFacts): Conflicts {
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
 * an app named, only a run from that app does: another app's run does not satisfy it, and a same-named
 * status or run that names no app cannot be told apart, so it is `unknown`.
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
  // a status carries no app, and a run that names none cannot be told apart: neither can be shown to be the pinned app's
  return runs.some((e) => named(e) && e.app === null) || statuses.some(named)
    ? 'unknown'
    : 'missing'
}

/** The `checks` set, and whether any result could not be classified (the cause of an `unknown`). */
function evaluateChecks(inputs: PrStateInputs): {
  state: ChecksState
  unclassified: boolean
} {
  const runs = latestByName(inputs.checkRuns.entries)
  const statuses = latestByName(inputs.statuses.entries)
  const seen = [...runs, ...statuses]
  const { rules, classic } = inputs
  const classicRequired =
    typeof classic === 'object' ? classic.required : classic === 'none' ? [] : inputs.branchRequired
  const required = [...(rules?.required ?? []), ...(classicRequired ?? [])]
  const stands = required.map((r) => standing(r, runs, statuses))
  const unclassified = seen.some((e) => e.outcome === 'unknown') || stands.includes('unknown')
  const done = (state: ChecksState): { state: ChecksState; unclassified: boolean } => ({
    state,
    unclassified,
  })

  if (seen.some((e) => e.outcome === 'fail')) return done('failing')
  if (!inputs.checkRuns.complete || !inputs.statuses.complete) return done('unreadable')
  if (seen.some((e) => e.outcome === 'unknown')) return done('unknown')
  if (
    rules === null ||
    rules.requiredMalformed ||
    (typeof classic === 'object' && classic.requiredMalformed)
  )
    return done('unreadable')
  if (rules.mergeGates) return done('unknown')
  if (stands.includes('unknown')) return done('unknown')
  if (stands.includes('missing') || stands.includes('running')) return done('pending')
  // an optional check still running could fail after an approval; a deployment waiting for a person is left out
  if (seen.some((e) => e.outcome === 'running' && !e.waiting)) return done('pending')
  // classic protection and the branch endpoint both unreadable: classic's required checks are not known
  if (classicRequired === null) return done('unreadable')
  return done(required.length === 0 ? 'none_required' : 'passing')
}

/** What one set of flags says: on when either is true, off when both are false, else unreadable. */
function ruleOfFlags(flags: ApprovalFlags): StaleApprovalRule {
  if (flags.dismissStale === true || flags.lastPush === true) return 'on'
  return flags.dismissStale === false && flags.lastPush === false ? 'off' : 'unreadable'
}

function combineRules(rules: readonly StaleApprovalRule[]): StaleApprovalRule {
  if (rules.includes('on')) return 'on'
  return rules.includes('unreadable') ? 'unreadable' : 'off'
}

/**
 * On when either source dismisses stale approvals or requires approval of the latest push. Off only
 * when both sources were read and neither does: a ruleset that says nothing counts as readable, a
 * classic protection that cannot be read does not.
 */
export function classifyStaleApprovalRule(
  rules: RulesFacts | null,
  classic: ClassicProtection,
): StaleApprovalRule {
  const fromRules: StaleApprovalRule =
    rules === null ? 'unreadable' : combineRules(rules.pullRequestRules.map(ruleOfFlags))
  const fromClassic: StaleApprovalRule =
    classic === 'none'
      ? 'off'
      : classic === 'unreadable'
        ? 'unreadable'
        : classic.reviews === null
          ? 'off'
          : ruleOfFlags(classic.reviews)
  return combineRules([fromRules, fromClassic])
}

/**
 * `yes` when the rules or readable classic protection require an up-to-date branch. `no` only when
 * both were read and neither does: the branch endpoint a non-admin can read has no such flag, so
 * with classic protection unreadable the answer is `unknown`.
 */
function classifyRequiresUpToDate(
  rules: RulesFacts | null,
  classic: ClassicProtection,
): RequiresUpToDate {
  const classicStrict = typeof classic === 'object' ? classic.strict : false
  if (rules?.strictPolicy === true || classicStrict === true) return 'yes'
  if (rules === null || rules.strictPolicy === null) return 'unknown'
  return classic === 'unreadable' || classicStrict === null ? 'unknown' : 'no'
}

function classifyBehind(pull: PullMergeFacts, behindBy: number | null): boolean | 'unknown' {
  if (pull.mergeableState === 'behind') return true
  return behindBy === null ? 'unknown' : behindBy > 0
}

export function classifyPrState(inputs: PrStateInputs): PrState {
  const { pull, rules, classic } = inputs
  const checks = evaluateChecks(inputs)
  const { headSha, baseRef, state, draft } = pull
  return {
    headSha,
    baseRef,
    state,
    draft,
    conflicts: classifyConflicts(pull),
    behind: classifyBehind(pull, inputs.behindBy),
    requiresUpToDate: classifyRequiresUpToDate(rules, classic),
    checks: checks.state,
    // the rules' merge-gate types are not known when the rules could not be read
    mergeGates: rules?.mergeGates ?? false,
    checkUnclassified: checks.unclassified,
    staleApprovalRule: classifyStaleApprovalRule(rules, classic),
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
  'Not approvable: the base branch has merge rules (workflows, code scanning or deployments) that PRowlet cannot check.'

/**
 * The lines of `renderPrStateLines` that stop an approval: the same sentences without the two that
 * only advise (the branch is behind a base that does not require it, the base keeps approvals after a
 * push). A review that is not an approval gives these as the reason.
 */
export function blockingStateLines(state: PrState): string[] {
  const behindOnlyAdvises = state.behind === true && state.requiresUpToDate === 'no'
  return renderPrStateLines({
    ...state,
    staleApprovalRule: 'on',
    ...(behindOnlyAdvises ? { behind: false } : {}),
  })
}

/** The lines about a pull request's state for a review's summary: fixed sentences, nothing from GitHub. */
export function renderPrStateLines(state: PrState): string[] {
  const lines: string[] = []
  if (state.state === 'closed') lines.push('Not approvable: this pull request is closed.')
  if (state.draft) lines.push('Not approvable until the pull request is ready for review.')
  if (state.conflicts !== 'clean') lines.push(CONFLICT_LINES[state.conflicts])
  if (state.checks === 'unknown') {
    if (state.checkUnclassified || !state.mergeGates) lines.push(CHECK_LINES.unknown)
    if (state.mergeGates) lines.push(MERGE_GATE_LINE)
  } else if (state.checks !== 'passing' && state.checks !== 'none_required')
    lines.push(CHECK_LINES[state.checks])
  if (state.behind === true) {
    lines.push('The branch is behind its base.')
    if (state.requiresUpToDate === 'yes')
      lines.push('The base requires an up-to-date branch; approval waits for it.')
  }
  if (state.behind === 'unknown' && state.requiresUpToDate !== 'no')
    lines.push('Whether the branch is behind its base could not be read.')
  if (state.requiresUpToDate === 'unknown')
    lines.push('Whether the base requires an up-to-date branch could not be read.')
  if (state.staleApprovalRule === 'off')
    lines.push('The base branch does not dismiss approvals when new commits are pushed.')
  else if (state.staleApprovalRule === 'unreadable')
    lines.push('Whether the base branch dismisses approvals on new commits could not be read.')
  return lines
}
