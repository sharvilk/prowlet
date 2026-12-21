// The doctor check for requesting changes: for each repository whose own entry in `config.toml` says
// `request_changes = true`, that the entry is its own and posts, and whether the default branch's classic protection
// limits who may dismiss reviews (PRowlet takes a request back by dismissing it, and a refused dismissal leaves a
// request standing on someone else's pull request). It also says when `prowlet request-changes` is off, and when a
// request still stands on a repository that no longer asks for them. Read-only: the one GitHub read is a GET of the
// default branch's protection, the state database is read as it is, and nothing is written anywhere.
//
//   config.toml ─► entries with request_changes = true ─► own entry + publish = "post"       ─► one result each
//                                                       └─► default branch ─► classic protection ─► dismissal limited | open | unreadable
//   state database ─► the switch, and the requests that stand ─► the off line, a stale standing request
//
// Only classic protection is read: it is the one place GitHub's API shows a limit on who may dismiss reviews. When it
// cannot be read (it needs admin access) or limits dismissals, the doctor says the account may not be able to take a
// request back.

import { resolveConfigFile } from './doctor-config.js'
import { getDefaultBranch, messageOf, readGithub, softReadUnlessLimited } from './github-api.js'
import { repoKey } from './github-parse.js'
import { requestChangesOn } from './requestSwitch.js'
import { result } from './doctor-types.js'
import type { CheckResult, StateView } from './doctor-types.js'
import type { DoctorPorts } from './doctor-checks.js'
import type { ConfigFile } from './ports.js'
import type { GithubHttp } from './watch-ports.js'
import type { RepoKey } from './watch-types.js'

/** What the read found out about who may dismiss reviews on a branch. */
export type DismissalLimit = 'limited' | 'open' | 'unreadable'

const NOT_PROTECTED = 'Branch not protected'
const MAY_NOT_TAKE_BACK = 'your account may not be able to take back a request for changes here'

const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/')

/** Whether classic protection of the branch restricts who may dismiss reviews; `open` also when the branch has no classic protection. */
export async function readDismissalLimit(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<DismissalLimit> {
  const [owner, name] = repo.split('/')
  return softReadUnlessLimited<DismissalLimit>('unreadable', async () => {
    const res = await readGithub(
      http,
      `/repos/${owner}/${name}/branches/${branchPath(branch)}/protection`,
      {},
      [403, 404],
    )
    if (res.status === 404) return messageOf(res.body) === NOT_PROTECTED ? 'open' : 'unreadable'
    if (res.status === 403) return 'unreadable'
    const body = res.body
    if (typeof body !== 'object' || body === null) return 'unreadable'
    const reviews = (body as Record<string, unknown>)['required_pull_request_reviews']
    if (reviews === undefined || reviews === null) return 'open'
    if (typeof reviews !== 'object') return 'unreadable'
    const restrictions = (reviews as Record<string, unknown>)['dismissal_restrictions']
    return restrictions !== undefined && restrictions !== null ? 'limited' : 'open'
  })
}

function dismissalResult(repo: string, limit: DismissalLimit): CheckResult {
  const id = `request.dismissal.${repo}`
  if (limit === 'open') {
    return result(
      id,
      'ok',
      `${repo}: its default branch's classic protection does not limit who may dismiss reviews (rulesets and organisation settings are not checked).`,
    )
  }
  if (limit === 'limited') {
    return result(
      id,
      'warn',
      `${repo}: its default branch limits who may dismiss reviews; ${MAY_NOT_TAKE_BACK}.`,
      `In the branch protection rule's "Restrict who can dismiss pull request reviews", add your account or a team you are on, or set request_changes = false under [repos."${repo}"] in config.toml.`,
    )
  }
  return result(
    id,
    'warn',
    `${repo}: whether its default branch limits who may dismiss reviews could not be read; if it does, ${MAY_NOT_TAKE_BACK}.`,
    `Classic branch protection needs admin access to read. Check the rule's "Restrict who can dismiss pull request reviews" under Settings, Branches, or set request_changes = false under [repos."${repo}"] in config.toml.`,
  )
}

export async function requestChecks(
  ports: DoctorPorts,
  store: StateView | null,
): Promise<CheckResult[]> {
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
  const asking = resolved.config.watch.repos.filter((r) => r.settings.requestChanges === true)
  let standing: { repo: string; number: number }[] = []
  let off: boolean | null = null
  try {
    if (store !== null) {
      standing = store.listStandingChangeRequests()
      off = !requestChangesOn(store.getState())
    }
  } catch {
    // an unreadable state database is the state check's to report
  }
  if (asking.length === 0 && standing.length === 0) return []

  const out: CheckResult[] = []
  if (off === true) {
    out.push(
      result(
        'request.switch',
        'ok',
        'prowlet request-changes is off: PRowlet requests no changes anywhere, and a review that would have is a Comment.',
        'prowlet request-changes on turns it back on.',
      ),
    )
  }
  const watching = new Set(asking.map((r) => r.pattern.toLowerCase()))
  for (const { repo, number } of standing) {
    if (watching.has(repo.toLowerCase())) continue
    out.push(
      result(
        `request.stale.${repo}#${number}`,
        'warn',
        `${repo}#${number}: a request for changes of PRowlet's still stands, but request_changes is not true in the repository's own entry any more.`,
        'PRowlet takes it back at its next pass, if your account may dismiss reviews there.',
      ),
    )
  }
  if (asking.length === 0) return out

  app.pinAccount(resolved.config.github.account)
  const http = app.github()
  for (const { pattern, settings } of asking) {
    const own = !pattern.includes('*')
    if (!own || settings.publish !== 'post') {
      out.push(
        result(
          `request.entry.${pattern}`,
          'fail',
          `${pattern}: request_changes = true needs the repository's own entry with publish = "post"${own ? '' : ', not an owner/* entry'}.`,
          `Put request_changes = true and publish = "post" under [repos."owner/name"] in config.toml.`,
        ),
      )
      continue
    }
    out.push(
      result(
        `request.entry.${pattern}`,
        'ok',
        `${pattern}: may request changes (request_changes = true in its own entry, with publish = "post").`,
      ),
    )
    const [owner, name] = pattern.split('/')
    const repo = repoKey(owner ?? '', name ?? '')
    let limit: DismissalLimit = 'unreadable'
    if (repo !== null) {
      try {
        limit = await readDismissalLimit(http, repo, await getDefaultBranch(http, repo))
      } catch {
        limit = 'unreadable'
      }
    }
    out.push(dismissalResult(pattern, limit))
  }
  return out
}
