// The read-only pull request state reader: every GitHub read it makes is a GET through the read
// port, and nothing it learns is sent anywhere. For one pull request at its current head it reads
//
//   GET /repos/{o}/{r}/pulls/{n}                         mergeable, mergeable_state, draft, state, head, base ref
//   GET /repos/{o}/{r}/rules/branches/{base}             required contexts, strict policy, pull request rule
//   GET /repos/{o}/{r}/branches/{base}/protection        classic protection (needs admin; 404 or 403 = unreadable)
//   GET /repos/{o}/{r}/commits/{head}/check-runs         paged
//   GET /repos/{o}/{r}/commits/{head}/status             paged
//   GET /repos/{o}/{r}/pulls/{n}/requested_reviewers     whether a team is asked
//
// and hands them to `classifyPrState` (prState.ts). The pull read fails loudly (a typed
// `GithubError`: the pull request cannot be judged without it). Every other read is soft: a read that
// fails, or a list longer than the page limit, becomes `unreadable` in the result, never a guess.
// GitHub is read once and not retried here: `mergeable` is null while GitHub works it out, which is
// reported as `computing`, and the caller reads again later.

import { messageOf, read } from './github-api.js'
import { GithubError } from './github-errors.js'
import { nextPage, splitRepoKey } from './github-parse.js'
import { classifyPrState, classifyStaleApprovalRule } from './prState.js'
import type { PrState, PrStateInputs, StaleApprovalRule } from './prState.js'
import {
  parseCheckRunsPage,
  parseClassicProtection,
  parsePullMergeFacts,
  parseRules,
  parseStatusesPage,
  parseTeamRequested,
} from './prStateParse.js'
import type { CheckEntry, ClassicFacts, RulesFacts } from './prStateParse.js'
import type { GithubHttp } from './watch-ports.js'
import type { RepoKey } from './watch-types.js'

const PAGE_SIZE = 100
/** Pages read of check runs or statuses; a longer list is reported as unreadable. */
export const MAX_CHECK_PAGES = 10

/** GitHub's message for a branch that has no classic protection (the caller was allowed to ask). */
const NOT_PROTECTED = 'Branch not protected'

const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/')

async function readRules(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<RulesFacts | null> {
  const { owner, name } = splitRepoKey(repo)
  try {
    const res = await read(http, `/repos/${owner}/${name}/rules/branches/${branchPath(branch)}`)
    return parseRules(res.body)
  } catch (error) {
    if (error instanceof GithubError) return null
    throw error
  }
}

async function readClassic(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<ClassicFacts | 'none' | 'unreadable'> {
  const { owner, name } = splitRepoKey(repo)
  try {
    const res = await read(
      http,
      `/repos/${owner}/${name}/branches/${branchPath(branch)}/protection`,
      {},
      [403, 404],
    )
    if (res.status === 404) return messageOf(res.body) === NOT_PROTECTED ? 'none' : 'unreadable'
    if (res.status === 403) return 'unreadable'
    return parseClassicProtection(res.body)
  } catch (error) {
    if (error instanceof GithubError) return 'unreadable'
    throw error
  }
}

/** Every page of a paged list, up to the limit; null when a read failed or the list is longer. */
async function readPages(
  http: GithubHttp,
  path: string,
  parse: (body: unknown) => CheckEntry[],
): Promise<CheckEntry[] | null> {
  const all: CheckEntry[] = []
  try {
    for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
      const res = await read(http, `${path}?per_page=${PAGE_SIZE}&page=${page}`)
      all.push(...parse(res.body))
      if (nextPage(res.headers['link']) === null) return all
    }
  } catch (error) {
    if (error instanceof GithubError) return null
    throw error
  }
  return null
}

async function readTeamRequested(http: GithubHttp, path: string): Promise<boolean | null> {
  try {
    return parseTeamRequested((await read(http, path)).body)
  } catch (error) {
    if (error instanceof GithubError) return null
    throw error
  }
}

/** The state of one pull request at its current head. Throws `GithubError` when the pull itself cannot be read. */
export async function readPrState(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<PrState> {
  const { owner, name } = splitRepoKey(repo)
  const base = `/repos/${owner}/${name}`
  const pull = parsePullMergeFacts((await read(http, `${base}/pulls/${number}`)).body)
  const inputs: PrStateInputs = {
    pull,
    rules: await readRules(http, repo, pull.baseRef),
    classic: await readClassic(http, repo, pull.baseRef),
    checkRuns: await readPages(
      http,
      `${base}/commits/${pull.headSha}/check-runs`,
      parseCheckRunsPage,
    ),
    statuses: await readPages(http, `${base}/commits/${pull.headSha}/status`, parseStatusesPage),
    teamReviewRequested: await readTeamRequested(
      http,
      `${base}/pulls/${number}/requested_reviewers`,
    ),
  }
  return classifyPrState(inputs)
}

/** The stale-approval rule of one branch: two reads (the rules, classic protection). */
export async function readStaleApprovalRule(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<StaleApprovalRule> {
  return classifyStaleApprovalRule(
    await readRules(http, repo, branch),
    await readClassic(http, repo, branch),
  )
}
