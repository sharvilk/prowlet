// The read-only pull request state reader: every GitHub read it makes is a GET through the read
// port, and nothing it learns is sent anywhere. For one pull request at its current head it reads
//
//   GET /repos/{o}/{r}/pulls/{n}                         mergeable, mergeable_state, draft, state, head, base ref
//   GET /repos/{o}/{r}/rules/branches/{base}             required checks, strict policy, pull request rule (paged)
//   GET /repos/{o}/{r}/branches/{base}/protection        classic protection (needs admin; 404 or 403 = unreadable)
//   GET /repos/{o}/{r}/branches/{base}                   only when classic protection is unreadable: whether it is enabled and which checks it requires, as a non-admin sees them
//   GET /repos/{o}/{r}/commits/{head}/check-runs         paged, compared with total_count
//   GET /repos/{o}/{r}/commits/{head}/status             paged
//   GET /repos/{o}/{r}/compare/{base}...{head}           behind_by: is the head behind its base (per_page=1)
//
// and hands them to `classifyPrState` (prState.ts). The pull read fails loudly (a typed
// `GithubError`: the pull request cannot be judged without it). Every other read is soft: a read that
// fails, or a list longer than the page limit, becomes `unreadable` in the result, never a guess.
// GitHub is read once and not retried here: `mergeable` is null while GitHub works it out, which is
// reported as `computing`, and the caller reads again later.

import { messageOf, readGithub } from './github-api.js'
import { GithubError } from './github-errors.js'
import { arr, nextPage, splitRepoKey } from './github-parse.js'
import { classifyPrState, classifyStaleApprovalRule } from './prState.js'
import type { PrState, PrStateInputs, StaleApprovalRule } from './prState.js'
import {
  parseCheckRunsPage,
  parseBehindBy,
  parseBranchRequired,
  parseClassicProtection,
  parsePullMergeFacts,
  parseRules,
  parseStatusesPage,
} from './prStateParse.js'
import type {
  BranchFacts,
  ClassicFacts,
  Listing,
  Page,
  RequiredCheck,
  RulesFacts,
} from './prStateParse.js'
import type { GithubHttp } from './watch-ports.js'
import type { RepoKey } from './watch-types.js'

const PAGE_SIZE = 100
/** Pages read of check runs or statuses; a longer list is reported as unreadable. */
export const MAX_CHECK_PAGES = 10

/** GitHub's message for a branch that has no classic protection (the caller was allowed to ask). */
const NOT_PROTECTED = 'Branch not protected'

const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/')

/** The `Link` header whatever the case of its name (the port lower-cases names, but a fake or another port may not). */
function linkOf(headers: Readonly<Record<string, string>>): string | undefined {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'link')
  return key === undefined ? undefined : headers[key]
}

type PageRead<T> = { items: T[]; total: number | null }

/**
 * Every page of a paged list, up to the limit. `complete` is false when a read failed, the list is
 * longer than the limit, or the items that came back do not match the list's own `total_count`;
 * the items read so far are kept, because a failure among them still counts. Without a total, a full last page with
 * no next link is also treated as cut short.
 */
async function readPages<T>(
  http: GithubHttp,
  path: string,
  take: (body: unknown) => PageRead<T>,
  checkCount: boolean,
): Promise<{ items: T[]; complete: boolean }> {
  const all: T[] = []
  try {
    for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
      const res = await readGithub(http, `${path}?per_page=${PAGE_SIZE}&page=${page}`)
      const got = take(res.body)
      all.push(...got.items)
      const link = linkOf(res.headers)
      if (nextPage(link) !== null) continue
      // a next link that cannot be followed is not the last page
      if (link !== undefined && /rel="next"/.test(link)) return { items: all, complete: false }
      if (!checkCount) return { items: all, complete: true }
      if (got.total !== null) return { items: all, complete: all.length === got.total }
      return { items: all, complete: got.items.length < PAGE_SIZE }
    }
  } catch (error) {
    if (!(error instanceof GithubError)) throw error
  }
  return { items: all, complete: false }
}

async function readRules(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<RulesFacts | null> {
  const { owner, name } = splitRepoKey(repo)
  try {
    const read = await readPages(
      http,
      `/repos/${owner}/${name}/rules/branches/${branchPath(branch)}`,
      (body) => ({ items: arr(body, 'rules'), total: null }),
      false,
    )
    return read.complete ? parseRules(read.items) : null
  } catch (error) {
    if (error instanceof GithubError) return null
    throw error
  }
}

/** What a non-admin can see of classic protection on the branch; null when that read failed. */
async function readBranchRequired(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<BranchFacts | null> {
  const { owner, name } = splitRepoKey(repo)
  try {
    const res = await readGithub(http, `/repos/${owner}/${name}/branches/${branchPath(branch)}`)
    return parseBranchRequired(res.body)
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
    const res = await readGithub(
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

async function readChecks(
  http: GithubHttp,
  path: string,
  parse: (body: unknown) => Page,
): Promise<Listing> {
  const read = await readPages(
    http,
    path,
    (body) => {
      const page = parse(body)
      return { items: page.entries, total: page.total }
    },
    true,
  )
  return { entries: read.items, complete: read.complete }
}

/** How many commits the base is ahead of the head; null when the compare read failed or is not a number. */
async function readBehindBy(http: GithubHttp, path: string): Promise<number | null> {
  try {
    return parseBehindBy((await readGithub(http, path)).body)
  } catch (error) {
    if (error instanceof GithubError) return null
    throw error
  }
}

/**
 * Classic protection as far as it can be known. When it cannot be read (not an admin), the branch
 * endpoint shows whether it is enabled and which checks it requires: a branch with it not enabled
 * counts as having none, so rulesets alone decide; otherwise the required checks are taken from it.
 */
async function readClassicView(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<{
  classic: ClassicFacts | 'none' | 'unreadable'
  branchRequired: RequiredCheck[] | null
}> {
  const classic = await readClassic(http, repo, branch)
  if (classic !== 'unreadable') return { classic, branchRequired: null }
  const seen = await readBranchRequired(http, repo, branch)
  if (seen !== null && !seen.enabled) return { classic: 'none', branchRequired: null }
  return { classic, branchRequired: seen === null ? null : seen.required }
}

/** The state of one pull request at its current head. Throws `GithubError` when the pull itself cannot be read. */
export async function readPrState(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<PrState> {
  const { owner, name } = splitRepoKey(repo)
  const base = `/repos/${owner}/${name}`
  const pull = parsePullMergeFacts((await readGithub(http, `${base}/pulls/${number}`)).body)
  const rules = await readRules(http, repo, pull.baseRef)
  const { classic, branchRequired } = await readClassicView(http, repo, pull.baseRef)
  const inputs: PrStateInputs = {
    pull,
    rules,
    classic,
    branchRequired,
    behindBy: await readBehindBy(
      http,
      `${base}/compare/${branchPath(pull.baseRef)}...${pull.headSha}?per_page=1`,
    ),
    checkRuns: await readChecks(
      http,
      `${base}/commits/${pull.headSha}/check-runs`,
      parseCheckRunsPage,
    ),
    statuses: await readChecks(http, `${base}/commits/${pull.headSha}/status`, parseStatusesPage),
  }
  return classifyPrState(inputs)
}

/** The stale-approval rule of one branch: two reads (the rules, classic protection). */
export async function readStaleApprovalRule(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<StaleApprovalRule> {
  const rules = await readRules(http, repo, branch)
  return classifyStaleApprovalRule(rules, (await readClassicView(http, repo, branch)).classic)
}
