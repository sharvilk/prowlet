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
//   GET /repos/{o}/{r}/actions/runs?head_sha={head}      only where a rule requires workflows: the runs on the head (paged)
//   GET /repos/{o}/{r}/commits/{base}/check-runs, status only for a head with nothing on it yet (see `HeadAge`): does the base have checks
//   GET /repos/{o}/{r}/pulls/{n}/reviews                 the publisher's review reader (publishFacts.ts): whose request for changes stands
//
// and hands them to `classifyPrState` (prState.ts). The pull read fails loudly (a typed
// `GithubError`: the pull request cannot be judged without it). Every other read is soft: a read that
// fails, or a list longer than the page limit, becomes `unreadable` in the result, never a guess; the review list
// is cut at five pages of 100 and a cut list is unreadable too. GitHub is read once and not retried here, except
// the review list when the caller gives a `sleep` (a network error, 5xx, 429 or rate-limit 403 is tried once more): `mergeable` is null while GitHub works it out, which is
// reported as `computing`, and the caller reads again later.

import { eachPage, messageOf, readGithub, softReadUnlessLimited } from './github-api.js'
import { arr, splitRepoKey } from './github-parse.js'
import { classifyPrState, classifyStaleApprovalRule } from './prState.js'
import type { ClassicProtection, PrState, PrStateInputs, StaleApprovalRule } from './prState.js'
import {
  parseBehindBy,
  parseBranchRequired,
  parseClassicProtection,
  parseRules,
} from './prStateBranch.js'
import type { RequiredCheck, RulesFacts } from './prStateBranch.js'
import { parseCheckRunsPage, parseStatusesPage } from './prStateChecks.js'
import type { Listing, Page } from './prStateChecks.js'
import { parseWorkflowRunsPage, workflowFileName } from './prStateWorkflows.js'
import type { WorkflowRun, WorkflowRuns } from './prStateWorkflows.js'
import { readReviewList } from './publishFacts.js'
import { parsePullMergeFacts } from './prStatePull.js'
import type { ReviewOpinion } from './prStateReviews.js'
import type { Sleep } from './publishFacts.js'
import type { GithubHttp, WatchStore } from './watch-ports.js'
import type { RepoKey } from './watch-types.js'

const PAGE_SIZE = 100
/** Pages read of any paged list (check runs, statuses, rules); a longer list is reported as unreadable. The tests use it to count the requests made before the reader stops. */
export const MAX_LIST_PAGES = 10

/** GitHub's message for a branch that has no classic protection (the caller was allowed to ask). */
const NOT_PROTECTED = 'Branch not protected'

const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/')

/**
 * Every page of a paged list, up to the limit. `complete` is false when a read failed, the list is
 * longer than the limit, or the items that came back do not match the list's own `total_count`;
 * the items read so far are kept, because a failure among them still counts. Without a total, a full last page with
 * no next link is also treated as cut short.
 */
async function readList<T>(
  http: GithubHttp,
  path: string,
  take: (body: unknown) => { items: T[]; total: number | null },
  checkCount: boolean,
): Promise<{ items: T[]; complete: boolean; limited?: boolean }> {
  const read = { items: [] as T[], total: null as number | null, lastPageSize: 0 }
  const query = path.includes('?') ? '&' : '?'
  return softReadUnlessLimited({ items: read.items, complete: false }, async () => {
    const end = await eachPage(
      http,
      (page) => `${path}${query}per_page=${PAGE_SIZE}&page=${page}`,
      (body) => {
        const got = take(body)
        read.items.push(...got.items)
        read.total = got.total
        read.lastPageSize = got.items.length
      },
      MAX_LIST_PAGES,
    )
    if (end !== 'last') {
      return { items: read.items, complete: false, limited: end === 'limit' }
    }
    if (!checkCount) return { items: read.items, complete: true }
    const complete =
      read.total === null ? read.lastPageSize < PAGE_SIZE : read.items.length === read.total
    return { items: read.items, complete }
  })
}

function readRules(http: GithubHttp, repo: RepoKey, branch: string): Promise<RulesFacts | null> {
  const { owner, name } = splitRepoKey(repo)
  return softReadUnlessLimited(null, async () => {
    const read = await readList(
      http,
      `/repos/${owner}/${name}/rules/branches/${branchPath(branch)}`,
      (body) => ({ items: arr(body, 'rules'), total: null }),
      false,
    )
    return read.complete ? parseRules(read.items) : null
  })
}

/** What a non-admin can see of classic protection on the branch; null when that read failed. */
function readBranchRequired(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<RequiredCheck[] | 'not_enabled' | null> {
  const { owner, name } = splitRepoKey(repo)
  return softReadUnlessLimited(null, async () =>
    parseBranchRequired(
      (await readGithub(http, `/repos/${owner}/${name}/branches/${branchPath(branch)}`)).body,
    ),
  )
}

function readClassic(http: GithubHttp, repo: RepoKey, branch: string): Promise<ClassicProtection> {
  const { owner, name } = splitRepoKey(repo)
  return softReadUnlessLimited<ClassicProtection>('unreadable', async () => {
    const res = await readGithub(
      http,
      `/repos/${owner}/${name}/branches/${branchPath(branch)}/protection`,
      {},
      [403, 404],
    )
    if (res.status === 404) return messageOf(res.body) === NOT_PROTECTED ? 'none' : 'unreadable'
    if (res.status === 403) return 'unreadable'
    return parseClassicProtection(res.body)
  })
}

async function readChecks(
  http: GithubHttp,
  path: string,
  parse: (body: unknown) => Page,
): Promise<Listing> {
  const read = await readList(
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

/** The workflow runs on the head: all of them, or why they are not all here. */
async function readWorkflowRuns(http: GithubHttp, path: string): Promise<WorkflowRuns> {
  let counted = 0
  const read = await readList(
    http,
    path,
    (body) => {
      const page = parseWorkflowRunsPage(body)
      counted = page.total
      return page
    },
    true,
  )
  if (read.limited || counted > PAGE_SIZE * MAX_LIST_PAGES) return 'too_many'
  // one entry that cannot be read might be the newest
  return read.complete && !read.items.includes(null) ? (read.items as WorkflowRun[]) : 'unreadable'
}

/** How many commits the base is ahead of the head; null when the compare read failed or is not a number. */
const readBehindBy = (http: GithubHttp, path: string): Promise<number | null> =>
  softReadUnlessLimited(null, async () => parseBehindBy((await readGithub(http, path)).body))

/**
 * Classic protection as far as it can be known. When it cannot be read (not an admin), the branch
 * endpoint shows whether it is enabled and which checks it requires: a branch with it not enabled
 * counts as having none, so rulesets alone decide; otherwise the required checks are taken from it.
 */
async function readClassicView(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<{ classic: ClassicProtection; branchRequired: RequiredCheck[] | null }> {
  const classic = await readClassic(http, repo, branch)
  if (classic !== 'unreadable') return { classic, branchRequired: null }
  const seen = await readBranchRequired(http, repo, branch)
  if (seen === 'not_enabled') return { classic: 'none', branchRequired: null }
  return { classic, branchRequired: seen }
}

/** The reviews the hold reads; null when a page failed or the list was cut at its page limit, since the newest are the ones missing. */
async function readStandingReviews(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  sleep: Sleep | undefined,
): Promise<ReviewOpinion[] | null> {
  const list = await readReviewList(http, repo, number, sleep)
  return list !== null && list.complete ? list.entries : null
}

/**
 * How old a head with no check run and no status must be to count as having none, where the base branch has checks: they
 * are reported some seconds after a push.
 */
export const NEW_HEAD_WAIT_MS = 3 * 60_000

/** How long ago PRowlet first saw the head. GitHub gives no time of a push; this is never longer ago than it. */
export type HeadAge = (headSha: string) => number

/** The age from the first sight the store has of the head: a pass's look, or the job that was queued for it. */
export function headAgeOf(
  store: Pick<WatchStore, 'headSeenAt' | 'listJobs'>,
  now: () => number,
  repo: RepoKey,
  number: number,
): HeadAge {
  return (headSha) => {
    const queued = store
      .listJobs()
      .filter((j) => sameRepo(j.repo, repo) && j.number === number && j.headSha === headSha)
      .map((j) => j.createdAt)
    const at = now()
    return at - Math.min(store.headSeenAt(repo, number, headSha) ?? at, at, ...queued)
  }
}

const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** Whether the base branch's newest commit has a check run or a status. A read that fails counts as yes: it holds. */
async function baseHasChecks(http: GithubHttp, commit: string): Promise<boolean> {
  for (const [list, parse] of [
    ['check-runs', parseCheckRunsPage],
    ['status', parseStatusesPage],
  ] as const) {
    const any = await softReadUnlessLimited(true, async () => {
      const read = await readGithub(http, `${commit}/${list}?per_page=1`)
      return parse(read.body).entries.length > 0
    })
    if (any) return true
  }
  return false
}

/** The state of one pull request at its current head. Throws `GithubError` when the pull itself cannot be read. */
export async function readPrState(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  sleep?: Sleep,
  headAge?: HeadAge,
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
    repo,
    workflowRuns:
      (rules?.requiredWorkflows.length ?? 0) > 0
        ? await readWorkflowRuns(http, `${base}/actions/runs?head_sha=${pull.headSha}`)
        : [],
    reviews: await readStandingReviews(http, repo, number, sleep),
  }
  const read = classifyPrState(inputs)
  const nothingYet =
    read.checks === 'none_required' &&
    inputs.checkRuns.entries.length === 0 &&
    inputs.statuses.entries.length === 0
  if (!nothingYet || headAge === undefined || sleep === undefined) return read
  const left = NEW_HEAD_WAIT_MS - headAge(pull.headSha)
  if (left <= 0 || !(await baseHasChecks(http, `${base}/commits/${branchPath(pull.baseRef)}`))) {
    return read
  }
  // the checks may not be there yet: wait until they would be, and read once more
  await sleep(left)
  return readPrState(http, repo, number, sleep)
}

/**
 * What `doctor` says about one branch: the stale-approval rule, the file names of the workflows its rules
 * require (null for a name a sentence should not repeat) and whether a merge rule cannot be judged. Two
 * reads (the rules, classic protection).
 */
export async function readBranchApprovalRules(
  http: GithubHttp,
  repo: RepoKey,
  branch: string,
): Promise<{
  stale: StaleApprovalRule
  workflows: (string | null)[]
  requiresWorkflows: boolean
  mergeGates: boolean
}> {
  const rules = await readRules(http, repo, branch)
  const { classic } = await readClassicView(http, repo, branch)
  return {
    stale: classifyStaleApprovalRule(rules, classic),
    workflows: rules?.requiredWorkflows.map((w) => workflowFileName(w.path)) ?? [],
    requiresWorkflows: rules?.requiresWorkflows ?? false,
    mergeGates: rules?.mergeGates ?? false,
  }
}
