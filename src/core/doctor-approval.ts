// The doctor check for approval: for each repository `config.toml` lets PRowlet approve in
// (`approve = true`), whether its default branch dismisses an approval when new commits are pushed.
// An approval that GitHub dismisses on a push, or one that must come from the latest push, behaves
// differently from one that stays, so a repository where that is off or cannot be read needs the
// owner's acknowledgement before approval is used there. Read-only: it asks GitHub for the default
// branch, its rules and its classic protection, and changes nothing.
//
//   config.toml ─► repositories with approve = true ─► default branch ─► rules + classic protection
//                                                    └─► on | off | unreadable ─► one result each

import { resolveConfig } from './config.js'
import { getDefaultBranch } from './github-api.js'
import { GithubError } from './github-errors.js'
import { readStaleApprovalRule } from './prStateReader.js'
import type { StaleApprovalRule } from './prState.js'
import { result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import type { DoctorPorts } from './doctor-checks.js'
import type { RepoKey } from './watch-types.js'

const ACKNOWLEDGE = 'approval will need your acknowledgement for this repository'

export function staleApprovalResult(repo: string, rule: StaleApprovalRule): CheckResult {
  const id = `approval.stale.${repo}`
  if (rule === 'on')
    return result(id, 'ok', `${repo}: its default branch dismisses approvals on new commits.`)
  if (rule === 'off')
    return result(
      id,
      'warn',
      `${repo}: its default branch does not dismiss approvals on new commits; ${ACKNOWLEDGE}.`,
      'Nothing to fix; PRowlet will ask you before it approves there.',
    )
  return result(
    id,
    'warn',
    `${repo}: whether its default branch dismisses approvals on new commits could not be read; ${ACKNOWLEDGE}.`,
    'Classic branch protection needs admin access to read; rulesets do not.',
  )
}

export async function approvalChecks(ports: DoctorPorts): Promise<CheckResult[]> {
  const { app } = ports
  let text: string
  try {
    const file = await app.readConfig()
    if (file.kind !== 'text') return []
    text = file.text
  } catch {
    return []
  }
  const resolved = resolveConfig(text, app.systemTimeZone())
  if (!resolved.ok) return []
  const approving = resolved.config.watch.repos.filter((r) => r.settings.approve === true)
  if (approving.length === 0) return []

  const out: CheckResult[] = []
  const http = app.github()
  for (const { pattern } of approving) {
    if (pattern.endsWith('/*')) {
      out.push(
        result(
          `approval.stale.${pattern}`,
          'warn',
          `${pattern}: approval is on for every repository it covers, which doctor cannot list; ${ACKNOWLEDGE}.`,
          'Name a repository in config.toml to have doctor check it.',
        ),
      )
      continue
    }
    let rule: StaleApprovalRule
    try {
      const branch = await getDefaultBranch(http, pattern as RepoKey)
      rule = await readStaleApprovalRule(http, pattern as RepoKey, branch)
    } catch (error) {
      if (!(error instanceof GithubError)) throw error
      rule = 'unreadable'
    }
    out.push(staleApprovalResult(pattern, rule))
  }
  return out
}
