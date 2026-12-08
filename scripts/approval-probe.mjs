// A live test of the approval path, for a throwaway repository only. It approves one pull request at its
// current head with the real writer and token source, prints the review's state, waits for the head to move,
// takes the approval back with the same code the head-move pass uses, prints the review's state again (expected
// DISMISSED), and reads the repository's stale-approval rule the way `prowlet doctor` does.
//
//   node scripts/approval-probe.mjs --repo owner/name-approval-test --pr N --account <login> [--owner <login>] [--wait-minutes M] [--poll-seconds S]
//
// It writes only to a throwaway repository: the name must end in -approval-test and its owner must be the signed-in
// account (or named by --owner). The token is the one `gh` holds for the account named by --account. It bypasses both approval switches by design: it calls the writer directly.
// Needs `pnpm build` first and a `gh` login that may review the pull request; GitHub refuses an approval by a
// pull request's own author, so open the pull request from another account. It refuses any repository whose name
// does not end in -approval-test, before any request is made. It never runs in tests or CI. It never prints the token.
//
//   1  read the pull request   2  APPROVE at that head   3  poll until the head moves   4  dismiss   5  read the rule
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { THROWAWAY_SUFFIX, ownerProblem, parseArgs } from './approval-probe-lib.mjs'

const say = (line) => process.stdout.write(`approval-probe: ${line}\n`)
const fail = (line, code = 1) => {
  process.stderr.write(`approval-probe: ${line}\n`)
  process.exit(code)
}

const parsed = parseArgs(process.argv.slice(2))
if ('error' in parsed) fail(parsed.error, 2)
const { repo, number, account, owner, waitMinutes, pollSeconds } = parsed

const dist = (path) =>
  import(pathToFileURL(new URL(`../dist/${path}`, import.meta.url).pathname).href)
let built
try {
  built = {
    token: await dist('ports/gh-token.js'),
    process: await dist('ports/process.js'),
    clock: await dist('ports/clock.js'),
    http: await dist('ports/github-http.js'),
    writer: await dist('ports/githubWriter.js'),
    withdraw: await dist('core/withdraw.js'),
    marker: await dist('core/marker.js'),
    api: await dist('core/github-api.js'),
    state: await dist('core/prStateReader.js'),
  }
} catch {
  fail('the built code is missing; run pnpm build first', 2)
}

const tokens = built.token.ghTokenSource({
  account: () => account,
  processes: built.process.nodeProcesses,
  clock: built.clock.systemClock,
  env: process.env,
  cwd: process.cwd(),
})
const http = built.http.githubHttp({ tokens })
const writer = built.writer.githubWriter({ tokens })
const base = `/repos/${repo}/pulls/${number}`

async function read(path) {
  const res = await http.get(path)
  if (res.status !== 200) fail(`${path} answered HTTP ${res.status}`)
  return res.body
}

async function pull() {
  const body = await read(base)
  const head = body?.head?.sha
  const full = body?.base?.repo?.full_name
  if (typeof head !== 'string' || typeof full !== 'string')
    fail('the pull request could not be read')
  return { head, state: body.state, full }
}

async function reviewState(id) {
  const body = await read(`${base}/reviews/${id}`)
  return typeof body?.state === 'string' ? body.state : 'unknown'
}

const signedIn = (await read('/user'))?.login
const problem = ownerProblem(repo, signedIn, owner)
if (problem !== null) fail(problem, 2)

const first = await pull()
if (first.full.toLowerCase() !== repo || !first.full.toLowerCase().endsWith(THROWAWAY_SUFFIX)) {
  fail(`the pull request belongs to ${first.full}, not to ${repo}: stopping`, 2)
}
if (first.state !== 'open') fail('the pull request is not open', 2)
say(`${repo}#${number} is open at ${first.head}`)

const marker = built.marker.markerFor(first.head)
const approved = await writer.createApprovalReview({
  repo,
  number,
  commitId: first.head,
  body: `Approval probe: this approval is withdrawn by the same code the head-move pass uses.\n\n${marker}`,
  comments: [],
})
if (!approved.ok) fail(`the approval was refused: ${approved.kind} (${approved.message})`)
say(
  `approved as review ${approved.reviewId}; GitHub says its state is ${await reviewState(approved.reviewId)}`,
)

say(
  `waiting up to ${waitMinutes} minutes for the head to move: push a commit to the pull request's branch now`,
)
const deadline = Date.now() + waitMinutes * 60_000
let moved = false
while (Date.now() < deadline) {
  await sleep(pollSeconds * 1000)
  const now = await pull()
  if (now.head !== first.head) {
    moved = true
    say(`the head moved to ${now.head}`)
    break
  }
}
if (!moved)
  say('the head did not move in time; withdrawing anyway, to leave the pull request clean')

const done = await built.withdraw.withdrawApproval(writer, {
  repo,
  number,
  reviewId: approved.reviewId,
  why: 'head_moved_approval_proven',
})
if (!done.ok) fail(`the withdrawal failed: ${done.kind}`)
const after = await reviewState(approved.reviewId)
say(`withdrawn; GitHub says the review's state is ${after} (expected DISMISSED)`)

try {
  const branch = await built.api.getDefaultBranch(http, repo)
  const rule = await built.state.readStaleApprovalRule(http, repo, branch)
  say(`the stale-approval rule of ${branch} reads as ${rule} (on, off or unreadable)`)
} catch {
  say('the stale-approval rule could not be read')
}
if (after !== 'DISMISSED') fail('the review is not DISMISSED')
say('ok')
