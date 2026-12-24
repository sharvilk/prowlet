// The doctor check for approval: for each repository `config.toml` lets PRowlet approve in
// (`approve = true`), whether its default branch dismisses an approval when new commits are pushed.
// An approval that GitHub dismisses on a push, or one that must come from the latest push, behaves
// differently from one that stays, so a repository where that is off or cannot be read needs the
// owner's acknowledgement before approval is used there. Read-only: it asks GitHub for the default
// branch, its rules and its classic protection, and changes nothing.
//
//   config.toml ─► repositories with approve = true ─► default branch ─► rules + classic protection
//                                                    └─► on | off | unreadable ─► one result each
//
// Where the rules require workflows, one more result says what an approval needs there; where they
// hold a rule PRowlet cannot judge, one says it never approves there.

import { resolveConfigFile } from './doctor-config.js'
import { getDefaultBranch, softRead } from './github-api.js'
import { repoKey } from './github-parse.js'
import { loweredNitsHold, noteAsideHolds } from './publication-policy.js'
import { readBranchApprovalRules } from './prStateReader.js'
import type { StaleApprovalRule } from './prState.js'
import { result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import type { DoctorPorts } from './doctor-checks.js'
import type { ConfigFile } from './ports.js'

type BranchRules = Awaited<ReturnType<typeof readBranchApprovalRules>>

const ACKNOWLEDGE = 'approval will need your acknowledgement for this repository'

/** Where the key goes: it is a per-repository key, so the fix names the entry it belongs in. */
function howToAcknowledge(repo: string): string {
  return `To accept it, add accept_stale_approval = true under [repos."${repo}"] in config.toml (the key is read per repository entry; a wildcard or another repository's entry does not cover it).`
}

/** The acknowledgement clause shared by the off and unreadable results. */
function acknowledgement(acknowledged: boolean): string {
  return acknowledged
    ? 'accept_stale_approval = true accepts that, so approval is allowed there'
    : ACKNOWLEDGE
}

function staleApprovalResult(
  repo: string,
  rule: StaleApprovalRule,
  acknowledged: boolean,
): CheckResult {
  const id = `approval.stale.${repo}`
  const status = acknowledged ? 'ok' : 'warn'
  if (rule === 'on')
    return result(id, 'ok', `${repo}: its default branch dismisses approvals on new commits.`)
  if (rule === 'off')
    return result(
      id,
      status,
      `${repo}: its default branch does not dismiss approvals on new commits; ${acknowledgement(acknowledged)}.`,
      acknowledged ? null : howToAcknowledge(repo),
    )
  return result(
    id,
    status,
    `${repo}: whether its default branch dismisses approvals on new commits could not be read; ${acknowledgement(acknowledged)}.`,
    acknowledged
      ? null
      : `Classic branch protection needs admin access to read; rulesets do not. ${howToAcknowledge(repo)}`,
  )
}

/** A branch with a merge rule PRowlet cannot judge: it never approves there. */
function mergeRulesResult(repo: string): CheckResult {
  return result(
    `approval.merge_rules.${repo}`,
    'warn',
    `${repo}: its default branch has merge rules PRowlet cannot check (code_scanning, required_deployments or a workflows rule it cannot read), so it never approves there.`,
  )
}

/** What an approval needs in a repository whose rules require workflows. */
function workflowsResult(repo: string, names: readonly (string | null)[]): CheckResult {
  const listed = names.map((name) => name ?? 'a file with an unusual name').join(', ')
  return result(
    `approval.workflows.${repo}`,
    'ok',
    `${repo}: its default branch requires workflows to pass (${listed}); PRowlet approves only when the newest run GitHub started for each on the head succeeded. A skipped or neutral run does not count.`,
  )
}

/** The repository's `hold_for_others`: on holds an approval while another reviewer's request for changes stands. */
function holdForOthersResult(repo: string, on: boolean): CheckResult {
  const id = `approval.hold.${repo}`
  return on
    ? result(
        id,
        'ok',
        `${repo}: hold_for_others is on; another reviewer's standing request for changes keeps PRowlet from approving.`,
      )
    : result(
        id,
        'ok',
        `${repo}: hold_for_others is off; PRowlet may approve over another reviewer's standing request for changes.`,
      )
}

/** The repository's `lowered_holds_approval`, shown only when on (by default a lowered finding holds nothing). */
function loweredHoldsResult(repo: string): CheckResult {
  return result(
    `approval.lowered.${repo}`,
    'ok',
    `${repo}: lowered_holds_approval is on; a finding the verifier or the tie-break lowered to a nit keeps PRowlet from approving.`,
  )
}

/** The repository's `note_aside_holds_approval`, shown only when off (the default holds). */
function noteAsideResult(repo: string): CheckResult {
  return result(
    `approval.note_aside.${repo}`,
    'ok',
    `${repo}: note_aside_holds_approval is off; a review whose findings one of your notes set aside may approve, and says so.`,
  )
}

/** The repository's `refuted_holds_approval`, shown only when `all` (the default is `lens`). */
function refutedHoldsResult(repo: string): CheckResult {
  return result(
    `approval.refuted.${repo}`,
    'ok',
    `${repo}: refuted_holds_approval is all; a finding the trace pass reported and the verifier refuted keeps PRowlet from approving, like one a lens reported.`,
  )
}

/** The repository's `approval_mode`, shown only when it is not `balanced` (the default). */
function approvalModeResult(repo: string, mode: 'strict' | 'lenient'): CheckResult {
  return result(
    `approval.mode.${repo}`,
    'ok',
    mode === 'strict'
      ? `${repo}: approval_mode is strict; PRowlet approves only a review with nothing above a nit (the default, balanced, also approves with comments when only minors remain and none of them must be fixed before merging).`
      : `${repo}: approval_mode is lenient; PRowlet approves a review whose only findings above a nit are minors, however many (the default, balanced, stops at a minor that must be fixed before merging), still never one with a major, a finding of the security lens, an intent finding, or an open question that is rated above minor, comes from the security lens or is about the pull request's description.`,
  )
}

/** The repository's `sensitive_files`, shown only when `hold` (the default is `post`). */
function sensitiveHoldResult(repo: string): CheckResult {
  return result(
    `approval.sensitive.${repo}`,
    'ok',
    `${repo}: sensitive_files is hold; a pull request that changes workflows, dependencies, ownership or settings, review instructions, migrations, secrets, infrastructure or files that run code by themselves is handed to you instead of being posted (the default, post, posts it and never approves it).`,
  )
}

/** The repository's `unusual_files`, shown only when `hold` (the default is `post`). */
function unusualHoldResult(repo: string): CheckResult {
  return result(
    `approval.unusual.${repo}`,
    'ok',
    `${repo}: unusual_files is hold; a pull request that changes a file that is neither source nor docs is handed to you, with a draft when its review has findings (the default, post, posts it).`,
  )
}

export async function approvalChecks(ports: DoctorPorts): Promise<CheckResult[]> {
  const { app } = ports
  let file: ConfigFile
  try {
    file = await app.readConfig()
  } catch {
    // an unreadable file is the config check's to report
    return []
  }
  const resolved = resolveConfigFile(app, file)
  if (resolved === null || !resolved.ok) return []
  const approving = resolved.config.watch.repos.filter((r) => r.settings.approve === true)
  if (approving.length === 0) return []

  const out: CheckResult[] = []
  app.pinAccount(resolved.config.github.account)
  const http = app.github()
  for (const { pattern, settings } of approving) {
    const acknowledged = settings.acceptStaleApproval === true
    const [owner, name] = pattern.split('/')
    const repo = repoKey(owner ?? '', name ?? '')
    const rules =
      repo === null
        ? null
        : await softRead<BranchRules | null>(null, async () =>
            readBranchApprovalRules(http, repo, await getDefaultBranch(http, repo)),
          )
    out.push(staleApprovalResult(pattern, rules?.stale ?? 'unreadable', acknowledged))
    if (rules?.mergeGates === true) out.push(mergeRulesResult(pattern))
    else if (rules?.requiresWorkflows === true) out.push(workflowsResult(pattern, rules.workflows))
    out.push(holdForOthersResult(pattern, settings.holdForOthers !== false))
    if (loweredNitsHold(settings.loweredHoldsApproval)) out.push(loweredHoldsResult(pattern))
    if (!noteAsideHolds(settings.noteAsideHoldsApproval)) out.push(noteAsideResult(pattern))
    if (settings.refutedHoldsApproval === 'all') out.push(refutedHoldsResult(pattern))
    if (settings.approvalMode === 'strict' || settings.approvalMode === 'lenient') {
      out.push(approvalModeResult(pattern, settings.approvalMode))
    }
    if (settings.sensitiveFiles === 'hold') out.push(sensitiveHoldResult(pattern))
    if (settings.unusualFiles === 'hold') out.push(unusualHoldResult(pattern))
  }
  return out
}
