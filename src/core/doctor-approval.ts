// The doctor check for approval: for each repository `config.toml` lets PRowlet approve in
// (`approve = true`), whether its default branch dismisses an approval when new commits are pushed.
// An approval that GitHub dismisses on a push, or one that must come from the latest push, behaves
// differently from one that stays, so a repository where that is off or cannot be read needs the
// owner's acknowledgement before approval is used there. Read-only: it asks GitHub for the default
// branch, its rules and its classic protection, and changes nothing.
//
//   config.toml ─► repositories with approve = true ─► default branch ─► rules + classic protection
//                                                    └─► on | off | unreadable ─► one result each

import { resolveConfigFile } from './doctor-config.js'
import { getDefaultBranch, softRead } from './github-api.js'
import { repoKey } from './github-parse.js'
import { readStaleApprovalRule } from './prStateReader.js'
import type { StaleApprovalRule } from './prState.js'
import { result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import type { DoctorPorts } from './doctor-checks.js'
import type { ConfigFile } from './ports.js'

const ACKNOWLEDGE = 'approval will need your acknowledgement for this repository'
const HOW_TO_ACKNOWLEDGE =
  "To accept it, set accept_stale_approval = true in this repository's entry of config.toml."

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
      acknowledged ? null : HOW_TO_ACKNOWLEDGE,
    )
  return result(
    id,
    status,
    `${repo}: whether its default branch dismisses approvals on new commits could not be read; ${acknowledgement(acknowledged)}.`,
    acknowledged
      ? null
      : `Classic branch protection needs admin access to read; rulesets do not. ${HOW_TO_ACKNOWLEDGE}`,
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
  const http = app.github()
  for (const { pattern, settings } of approving) {
    const acknowledged = settings.acceptStaleApproval === true
    if (pattern.endsWith('/*')) {
      out.push(
        result(
          `approval.stale.${pattern}`,
          'warn',
          `${pattern}: approval is on for every repository it covers, which doctor cannot list; ${acknowledgement(acknowledged)}.`,
          'Name a repository in config.toml to have doctor check it.',
        ),
      )
      continue
    }
    const [owner, name] = pattern.split('/')
    const repo = repoKey(owner ?? '', name ?? '')
    const rule =
      repo === null
        ? 'unreadable'
        : await softRead<StaleApprovalRule>('unreadable', async () =>
            readStaleApprovalRule(http, repo, await getDefaultBranch(http, repo)),
          )
    out.push(staleApprovalResult(pattern, rule, acknowledged))
  }
  return out
}
