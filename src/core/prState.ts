// The pull request state, as closed sets. `readPrState` (prStateReader.ts) gathers what GitHub says
// about one pull request at its current head; `classifyPrState` here turns it into the sets below;
// `renderPrStateLines` writes them as fixed sentences for a review's summary. Anything outside a set
// becomes `unknown` (or `unreadable` when a read failed), which a caller must treat as "not
// approvable". Nothing here reads or sends anything, and no text from GitHub (a check name, a branch
// name) reaches a sentence, but for a required workflow's file name made of plain characters.
//
//   pull ─────────────► conflicts, behind, draft
//   check runs ───┐
//   commit status ┴───► checks   (against the required contexts of the rules and of classic protection)
//   rules, classic ───► requires_up_to_date, stale-approval rule
//   rules, workflow runs ► required workflow (prStateWorkflows.ts)

import { latestByName } from './prStateChecks.js'
import type { CheckEntry, Listing, Outcome } from './prStateChecks.js'
import type { ApprovalFlags, ClassicFacts, RequiredCheck, RulesFacts } from './prStateBranch.js'
import type { PullHead, PullMergeFacts } from './prStatePull.js'
import { standingChangeRequests } from './prStateReviews.js'
import type { ReviewOpinion, StandingRequest } from './prStateReviews.js'
import { evaluateWorkflows } from './prStateWorkflows.js'
import type { WorkflowHold, WorkflowRuns, WorkflowsState } from './prStateWorkflows.js'

export type Conflicts = 'clean' | 'conflicting' | 'computing' | 'unknown'
export type ChecksState =
  'passing' | 'failing' | 'pending' | 'not_reported' | 'none_required' | 'unreadable' | 'unknown'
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
   * A workflow the base branch's rules require has not passed on the head; null when all have, or none
   * is required. One still running is `pending` in `checks`, not here.
   */
  requiredWorkflow: WorkflowHold | null
  /**
   * The base branch has rules that gate a merge in a way PRowlet cannot judge (code scanning,
   * deployments, a workflows rule it cannot read). False when the rules could not be read: then they are not known, and `checks`
   * says so (`unreadable`) unless a result already failed or was not recognised.
   */
  mergeGates: boolean
  /** A check run, status or required check could not be classified (an unrecognised word, an unnamed app). */
  checkUnclassified: boolean
  staleApprovalRule: StaleApprovalRule
  /**
   * The reviewers (lower-case logins) whose latest review is a request for changes that has not been
   * dismissed, with that review's id, the author's and the owner's included; null when the reviews could not be read.
   */
  changeRequestedBy: StandingRequest[] | null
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
  /** The `owner/name` the runs' addresses are matched against. */
  repo: string
  /** The workflow runs on the head, read only where a rule requires a workflow (else empty). */
  workflowRuns: WorkflowRuns
  /** The pull request's reviews; null when they could not be read. */
  reviews: readonly ReviewOpinion[] | null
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
function evaluateChecks(
  inputs: PrStateInputs,
  workflows: WorkflowsState,
): {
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
  // an optional check still running could fail after an approval; a deployment waiting for a person is left out
  if (
    workflows.running ||
    stands.includes('running') ||
    seen.some((e) => e.outcome === 'running' && !e.waiting)
  )
    return done('pending')
  // a required check with no run and no status at all: nothing was read as running, so it is not called running
  if (stands.includes('missing')) return done('not_reported')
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
  const workflows = evaluateWorkflows(
    rules?.requiredWorkflows ?? [],
    inputs.workflowRuns,
    inputs.repo,
    pull.headSha,
  )
  const checks = evaluateChecks(inputs, workflows)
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
    requiredWorkflow: workflows.hold,
    // the rules' merge-gate types are not known when the rules could not be read
    mergeGates: rules?.mergeGates ?? false,
    checkUnclassified: checks.unclassified,
    staleApprovalRule: classifyStaleApprovalRule(rules, classic),
    changeRequestedBy: inputs.reviews === null ? null : standingChangeRequests(inputs.reviews),
  }
}

/**
 * One fixed sentence about the state for a review's summary. `blocks` says the condition stops an
 * approval; the others only matter to the owner, so a posted Comment leaves them out. `ownerSide` marks
 * a note about the owner's own configuration (the stale-approval rule), which a posted Comment never
 * lists even while it blocks, because its author reads it. Nothing here comes from GitHub's text.
 */
export type StateNote = {
  text: string
  blocks: boolean
  /** The note describes the owner's own configuration, so a posted Comment never lists it. */
  ownerSide: boolean
  /** A short clause for "Not approved because: ..."; set on the notes that can block. */
  because?: string
  /**
   * The note is about what PRowlet could not read or does not recognise, which the pull request's author
   * cannot act on: a posted Comment words it neutrally and only the owner's notification carries the exact
   * clause. False for a note about the pull request itself.
   */
  ownLimit: boolean
}

const note = (text: string, because?: string, blocks = true, ownerSide = false): StateNote => ({
  text,
  blocks,
  ownerSide,
  ownLimit: false,
  ...(because === undefined ? {} : { because }),
})

/** A note about PRowlet's own reading limit (see `StateNote.ownLimit`). */
const limitNote = (text: string, because: string, blocks = true, ownerSide = false): StateNote => ({
  ...note(text, because, blocks, ownerSide),
  ownLimit: true,
})

/** What a review says when the state could not be read at all. */
export const STATE_UNREAD_NOTE: StateNote = limitNote(
  "The pull request's state could not be read.",
  "the pull request's state could not be read",
)

const CONFLICT_NOTES: Readonly<Record<Exclude<Conflicts, 'clean'>, StateNote>> = {
  conflicting: note(
    'Not approvable until the merge conflict is fixed.',
    'the pull request has a merge conflict',
  ),
  computing: note(
    'GitHub is still working out whether there is a merge conflict; approval waits for it.',
    'GitHub is still working out whether there is a merge conflict',
  ),
  unknown: limitNote(
    'Not approvable: whether there is a merge conflict could not be read.',
    'whether the pull request has a merge conflict could not be read',
  ),
}

/** A state note's sentence without its claim that an approval waits, for a review no approval follows. */
export const withoutWait = (text: string): string =>
  text.replace(/; approval waits for (?:them|it)\.$/, '.')

/** The clause of the note for checks that are still running; a Comment whose only blocking note says exactly this waits for them. */
export const CHECKS_RUNNING_CLAUSE = 'the checks are still running'

const CHECK_NOTES: Readonly<Record<Exclude<ChecksState, 'passing' | 'none_required'>, StateNote>> =
  {
    failing: note('Not approvable until the checks pass.', 'the checks have not passed'),
    pending: note('Checks are still running; approval waits for them.', CHECKS_RUNNING_CLAUSE),
    not_reported: note(
      'Not approvable: a required check has not reported.',
      'a required check has not reported',
    ),
    unreadable: limitNote(
      'Not approvable: the checks could not be read.',
      'the checks could not be read',
    ),
    unknown: limitNote(
      'Not approvable: a check result was not one PRowlet recognises.',
      'a check result was not one PRowlet recognises',
    ),
  }

const MERGE_GATE_NOTE = limitNote(
  'Not approvable: the base branch has merge rules (workflows, code scanning or deployments) that PRowlet cannot check.',
  'the base branch has merge rules PRowlet cannot check',
)

function workflowNote({ why, name }: WorkflowHold): StateNote {
  const which = name === null ? 'a required workflow' : `the required workflow ${name}`
  if (why === 'not_passed') {
    return note(`Not approvable until ${which} passes.`, `${which} has not passed`)
  }
  if (why === 'not_reported') {
    return note(`Not approvable: ${which} has not reported.`, `${which} has not reported`)
  }
  // the rest is what PRowlet does not count or could not read, nothing the author has to fix
  const said = {
    skipped: `${which} was skipped, which PRowlet does not count as passed`,
    neutral: `${which} ended neutral, which PRowlet does not count as passed`,
    too_many: `there are too many workflow runs to tell whether ${which} passed`,
    unreadable: `whether ${which} passed could not be read`,
  }[why]
  return limitNote(`Not approvable: ${said}.`, said)
}

/** The notes about a pull request's state, in the order a review lists them. */
export function stateNotes(state: PrState, staleAcknowledged?: boolean): StateNote[] {
  const notes: StateNote[] = []
  if (state.state === 'closed') {
    notes.push(note('Not approvable: this pull request is closed.', 'the pull request is closed'))
  }
  if (state.draft) {
    notes.push(
      note(
        'Not approvable until the pull request is ready for review.',
        'the pull request is a draft',
      ),
    )
  }
  if (state.conflicts !== 'clean') notes.push(CONFLICT_NOTES[state.conflicts])
  if (state.checks === 'unknown') {
    if (state.checkUnclassified || !state.mergeGates) notes.push(CHECK_NOTES.unknown)
    if (state.mergeGates) notes.push(MERGE_GATE_NOTE)
  } else if (state.checks !== 'passing' && state.checks !== 'none_required') {
    notes.push(CHECK_NOTES[state.checks])
  }
  if (state.requiredWorkflow !== null) notes.push(workflowNote(state.requiredWorkflow))
  if (state.behind === true) {
    // behind a base that does not require an up-to-date branch is only a note; the clause says only
    // that the branch is behind, because the requirement has its own note (stated, or unread)
    notes.push(
      note(
        'The branch is behind its base.',
        'the branch is behind its base',
        state.requiresUpToDate !== 'no',
      ),
    )
    if (state.requiresUpToDate === 'yes') {
      notes.push(
        note(
          'The base requires an up-to-date branch; approval waits for it.',
          'the base requires an up-to-date branch',
        ),
      )
    }
  }
  if (state.behind === 'unknown' && state.requiresUpToDate !== 'no') {
    notes.push(
      limitNote(
        'Whether the branch is behind its base could not be read.',
        'whether the branch is behind its base could not be read',
      ),
    )
  }
  if (state.requiresUpToDate === 'unknown') {
    // unknown only matters while the branch may be behind
    notes.push(
      limitNote(
        'Whether the base requires an up-to-date branch could not be read.',
        'whether the base requires an up-to-date branch could not be read',
        state.behind !== false,
      ),
    )
  }
  // The acknowledgement is the repository's own: unless the caller says it is given, the stale-approval notes only inform.
  const staleBlocks = staleAcknowledged === false
  if (state.staleApprovalRule === 'off') {
    notes.push(
      note(
        'The base branch does not dismiss approvals when new commits are pushed.',
        'the base branch does not dismiss approvals on new commits and this repository has not accepted that',
        staleBlocks,
        true,
      ),
    )
  } else if (state.staleApprovalRule === 'unreadable') {
    notes.push(
      limitNote(
        'Whether the base branch dismisses approvals on new commits could not be read.',
        'whether the base branch dismisses approvals on new commits could not be read and this repository has not accepted that',
        staleBlocks,
        true,
      ),
    )
  }
  return notes
}

/**
 * The notes that stop an approval for the state alone (the stale-approval rule is the repository's own
 * acknowledgement, not the state): every blocking note, and the merge-gate note when nothing else blocks.
 */
export function stateBlocks(state: PrState): StateNote[] {
  const blocking = stateNotes(state).filter((n) => n.blocks)
  return state.mergeGates && blocking.length === 0 ? [MERGE_GATE_NOTE] : blocking
}

/** The lines about a pull request's state for a review's summary: fixed sentences, nothing from GitHub. */
export function renderPrStateLines(state: PrState): string[] {
  return stateNotes(state).map((n) => n.text)
}
