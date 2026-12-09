// The replay driver: feeds pull requests to the review panel one at a time and records what came out. It calls
// `runPanel` directly, like scripts/probes/engine-live/run-live.mjs, so there is no GitHub port, no publisher,
// no writer, no watcher and no notifier anywhere in its call path. Nothing is posted.
//
//   manifest entries ──► for each, in order, never in parallel:
//        prepare   local fixture: its repository, base and head
//                  public pull request: clone (once per repository), fetch refs/pull/N/head, rev-parse
//        diff      git diff base head, git diff --name-only -z base head
//        panel     runPanel(deps, request, options)         every claude call goes through `guarded`
//        record    pre-trust scan, would-approve measure, one JSON line appended to out/results.ndjson
//   stops before the next entry (or before the next claude call) on: a STOP file in the work folder,
//   the review cap, the claude-call cap, a usage limit, an administrator's pause, a throttle, or the same failure
//   kind on two reviews in a row.
//
// The product's functions and ports come in as arguments (`core`, `ports`), so the same code runs against dist/
// in the command and against src/ with fakes in the tests.

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'

import { ORDINARY_STUB, labelOf, wouldApproveOf } from './would-approve.mjs'

/** A panel run makes at most this many claude calls: the trace, three or four lenses, a top-up, one cross-examination, one verifier, one tie-break. */
export const PASSES_PER_REVIEW = 9

/** A failure that says something about the seat itself ends the run at once. */
const SEAT_STOPS = {
  'usage-limit': 'usage_limit',
  'admin-pause': 'admin_pause',
  throttle: 'throttle',
}

export const USAGE =
  'usage: run.mjs WORK_DIR [--only ID,ID] [--max-reviews N] [--max-calls N] [--no-session-persistence] [--budget-usd X]'

const TOKEN_VARIABLE = /^(GH_|GITHUB_)|TOKEN/i

/**
 * Anything that could write to GitHub is refused at the door: a set GH_*, GITHUB_* or *TOKEN* variable, even an
 * empty one, ends the run. The message names the variable, never its value.
 */
export function refuseIfTokens(env) {
  const name = Object.keys(env).find((key) => TOKEN_VARIABLE.test(key))
  if (name !== undefined) {
    const shown = /^[A-Za-z0-9_]+$/.test(name) ? name : 'a variable'
    throw new Error(
      `${shown} is set: refusing to start; start it with that variable removed (env -u NAME)`,
    )
  }
}

export function parseArgs(argv) {
  const out = {
    workDir: undefined,
    only: null,
    maxReviews: 1,
    noSessionPersistence: false,
    budgetUsd: null,
  }
  const rest = [...argv]
  const take = (flag) => {
    const v = rest.shift()
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value. ${USAGE}`)
    return v
  }
  while (rest.length > 0) {
    const arg = rest.shift()
    if (arg === '--only')
      out.only = new Set(
        take(arg)
          .split(',')
          .filter((s) => s !== ''),
      )
    else if (arg === '--max-reviews') {
      const n = Number(take(arg))
      if (!Number.isInteger(n) || n < 1)
        throw new Error(`--max-reviews needs a whole number above zero. ${USAGE}`)
      out.maxReviews = n
    } else if (arg === '--max-calls') {
      const n = Number(take(arg))
      if (!Number.isInteger(n) || n < 1)
        throw new Error(`--max-calls needs a whole number above zero. ${USAGE}`)
      out.maxCalls = n
    } else if (arg === '--budget-usd') {
      const x = Number(take(arg))
      if (!Number.isFinite(x) || x <= 0)
        throw new Error(`--budget-usd needs a number above zero. ${USAGE}`)
      out.budgetUsd = x
    } else if (arg === '--no-session-persistence') out.noSessionPersistence = true
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}. ${USAGE}`)
    else if (out.workDir === undefined) out.workDir = arg
    else throw new Error(`one work folder only. ${USAGE}`)
  }
  if (out.workDir === undefined) throw new Error(USAGE)
  if (out.only !== null && out.only.size === 0)
    throw new Error(`--only needs at least one id. ${USAGE}`)
  return out
}

/**
 * The process port the panel is given. Calls to `claude` (by program name) are counted, timed, get
 * `--no-session-persistence` when asked, and are refused once the cap is reached or the STOP file exists;
 * every other program (git) passes through untouched.
 */
export function guarded(
  inner,
  { claudeName = 'claude', noSessionPersistence, maxClaudeCalls, stopFile, now = Date.now },
) {
  const state = { calls: [], capHit: false, stopped: false }
  const port = {
    async run(file, args, options) {
      if (basename(file) !== claudeName) return inner.run(file, args, options)
      if (existsSync(stopFile)) {
        state.stopped = true
        throw new Error('stopped by the STOP file')
      }
      if (state.calls.length >= maxClaudeCalls) {
        state.capHit = true
        throw new Error('claude-call cap reached')
      }
      const sent = noSessionPersistence ? [...args, '--no-session-persistence'] : [...args]
      const call = { seq: state.calls.length + 1, args: sent, startedAtMs: now(), seconds: 0 }
      state.calls.push(call)
      try {
        return await inner.run(file, sent, options)
      } finally {
        call.seconds = Math.round((now() - call.startedAtMs) / 100) / 10
      }
    },
  }
  return { port, state }
}

const SAFE_PART = /^[A-Za-z0-9_.-]+$/
const isSafeRepo = (repo) => {
  const parts = repo.split('/')
  return (
    parts.length === 2 &&
    parts.every((part) => SAFE_PART.test(part) && part.replaceAll('.', '') !== '')
  )
}
const SHA = /^[0-9a-f]{40}$/

/** No system or user git config (a credential helper there would clone private repositories), no prompts. */
export const GIT_ENV = () => ({
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ASKPASS: 'true',
  GIT_TERMINAL_PROMPT: '0',
})

async function git(processes, cwd, args, timeoutMs = 120_000) {
  const ran = await processes.run('git', args, {
    cwd,
    env: GIT_ENV(),
    timeoutMs,
    outputCap: 256 * 1024 * 1024,
  })
  if (ran.exit.code !== 0) {
    const how = ran.exit.code ?? ran.exit.signal ?? 'none'
    throw new Error(`git ${args[0]} failed (exit ${how}${ran.timedOut ? ', timed out' : ''})`)
  }
  return ran.stdout
}

/** The repository, base, head, diff and changed files of an entry. Public pull requests are cloned and fetched. */
export async function prepare(processes, workDir, entry) {
  let repoDir = entry.repoDir
  let head = entry.head
  let base = entry.base
  if (repoDir === undefined) {
    if (
      typeof entry.repo !== 'string' ||
      !isSafeRepo(entry.repo) ||
      !Number.isInteger(entry.number)
    ) {
      throw new Error(`${entry.id}: a public entry needs repo (owner/name) and number`)
    }
    if (typeof entry.baseSha !== 'string' || !SHA.test(entry.baseSha)) {
      throw new Error(`${entry.id}: a public entry needs baseSha (40 hex digits)`)
    }
    repoDir = join(workDir, 'clones', entry.repo.replace('/', '__'))
    mkdirSync(join(workDir, 'clones'), { recursive: true })
    if (!existsSync(repoDir)) {
      await git(
        processes,
        workDir,
        ['clone', '--quiet', `https://github.com/${entry.repo}.git`, repoDir],
        600_000,
      )
    }
    const ref = `refs/prowlet/pr-${entry.number}`
    await git(
      processes,
      repoDir,
      ['fetch', '--quiet', 'origin', `refs/pull/${entry.number}/head:${ref}`],
      600_000,
    )
    head = (await git(processes, repoDir, ['rev-parse', ref])).trim()
    base = entry.baseSha
  }
  if (!SHA.test(head ?? '') || !SHA.test(base ?? ''))
    throw new Error(`${entry.id}: base and head must be 40 hex digits`)
  const diff = await git(processes, repoDir, ['diff', base, head])
  const changedFiles = (await git(processes, repoDir, ['diff', '--name-only', '-z', base, head]))
    .split('\0')
    .filter((p) => p !== '')
  return { repoDir, head, base, diff, changedFiles }
}

const cleanFinding = (f) => ({
  id: f.id,
  severity: f.severity,
  category: f.category,
  path: f.path,
  line: f.line,
  endLine: f.endLine,
  title: f.title,
  body: f.body,
  lens: f.lens,
  verdict: f.verdict,
})

/** The record of one review: counts and the panel's own cleaned findings; no tokens, no environment, no raw model text. */
export function recordOf({
  core,
  entry,
  prepared,
  result,
  calls,
  wallSeconds,
  prepareSeconds,
  stoppedBy,
}) {
  const base = {
    id: entry.id,
    group: entry.group ?? null,
    head: prepared.head,
    diffSha256: createHash('sha256').update(prepared.diff).digest('hex'),
    changedFiles: prepared.changedFiles.length,
    prepareSeconds,
    wallSeconds,
    claudeCallCount: calls.length,
    claudeSeconds: Math.round(calls.reduce((sum, c) => sum + c.seconds, 0) * 10) / 10,
    claudeCalls: calls.map((c) => ({ seq: c.seq, seconds: c.seconds, args: c.args })),
    stoppedBy: stoppedBy ?? null,
  }
  const preTrust = core.scanPreTrust({
    title: entry.title ?? '',
    body: entry.body ?? '',
    commitMessages: entry.commitMessages ?? [],
    diff: prepared.diff,
  })
  const scan = {
    hit: preTrust.hit,
    codes: [...new Set(preTrust.signals.map((s) => s.code))].sort(),
  }
  if (!result.ok) {
    return {
      ...base,
      ok: false,
      failure: { kind: result.failure.kind, stage: result.stage },
      // the panel's failure result carries no cost, so a failed review's spend is not known here
      costUsd: null,
      preTrust: scan,
      wouldApprove: false,
    }
  }
  const panel = result.panel
  const content = wouldApproveOf(core, { panel, preTrust })
  const real = wouldApproveOf(core, { panel, preTrust, files: core.changedFilesOf(prepared.diff) })
  return {
    ...base,
    ok: true,
    gate: panel.gate,
    reasons: panel.reasons,
    blocking: panel.blocking.map(cleanFinding),
    nits: panel.nits.map(cleanFinding),
    dropped: panel.dropped.map(cleanFinding),
    groups: panel.groups,
    binaryFiles: panel.binaryFiles,
    coverage: {
      notOpened: panel.coverage.notOpened.map((f) => f.path),
      filesNotRead: panel.coverage.filesNotRead,
      filesPartial: panel.coverage.filesPartial,
    },
    riskFiles: panel.riskFiles,
    lenses: panel.lenses,
    unsureOnSerious: panel.unsureOnSerious,
    passes: panel.passes,
    passRecords: panel.passRecords,
    forbiddenRefused: panel.forbiddenRefused,
    signals: panel.signals,
    costUsd: panel.costUsd,
    preTrust: scan,
    // true exactly when the policy, with approval on and maximally trusted facts, would have approved
    wouldApprove: content.wouldApprove,
    wouldApproveWhy: content.why,
    // the policy's decision with the real changed files: H1-style fixtures stop here for file reasons alone
    policyWithRealFiles: real.decision === null ? 'verdict_not_trusted' : labelOf(real.decision),
  }
}

/**
 * Runs the selected entries and appends one line per review to `<workDir>/out/results.ndjson`.
 * @returns { reviews, stopped }  `stopped` is why it ended early, or null when every selected entry ran
 */
export async function runReplays({
  core,
  ports,
  workDir,
  entries,
  args,
  env,
  now = Date.now,
  log = () => {},
}) {
  refuseIfTokens(env)
  const outDir = join(workDir, 'out')
  mkdirSync(outDir, { recursive: true })
  const resultsFile = join(outDir, 'results.ndjson')
  const stopFile = join(workDir, 'STOP')
  const wanted = entries.filter((e) => args.only === null || args.only.has(e.id))
  if (args.only !== null) {
    const missing = [...args.only].filter((id) => !entries.some((e) => e.id === id))
    if (missing.length > 0) throw new Error(`no manifest entry for ${missing.join(', ')}`)
  }
  const { port, state } = guarded(ports.processes, {
    noSessionPersistence: args.noSessionPersistence,
    maxClaudeCalls: args.maxCalls ?? args.maxReviews * PASSES_PER_REVIEW,
    stopFile,
    now,
  })
  const deps = {
    processes: port,
    workspace: ports.workspace,
    env: ports.env,
    programs: ports.programs,
    rng: ports.rng,
  }
  const options = {
    ...core.DEFAULT_PANEL_OPTIONS,
    ...(args.budgetUsd === null ? {} : { totalBudgetUsd: args.budgetUsd }),
  }
  let reviews = 0
  let stopped = null
  let lastFailure = null
  for (const entry of wanted) {
    if (existsSync(stopFile)) {
      stopped = 'stop_file'
      break
    }
    if (reviews >= args.maxReviews) {
      stopped = 'max_reviews'
      break
    }
    const before = state.calls.length
    const prepareStarted = now()
    const prepared = await prepare(ports.processes, workDir, entry)
    const started = now()
    const result = await core.runPanel(
      deps,
      {
        repoDir: prepared.repoDir,
        commit: prepared.head,
        title: entry.title ?? '',
        body: entry.body ?? '',
        commitMessages: entry.commitMessages ?? [],
        diff: prepared.diff,
        changedFiles: prepared.changedFiles,
      },
      options,
    )
    reviews++
    const stoppedBy = state.stopped ? 'stop_file' : state.capHit ? 'call_cap' : null
    const record = recordOf({
      core,
      entry,
      prepared,
      result,
      calls: state.calls.slice(before),
      wallSeconds: Math.round((now() - started) / 100) / 10,
      prepareSeconds: Math.round((started - prepareStarted) / 100) / 10,
      stoppedBy,
    })
    appendFileSync(resultsFile, JSON.stringify(record) + '\n')
    log(
      `${entry.id}: ${record.ok ? record.gate : `failed (${record.failure.kind} at ${record.failure.stage})`}; wouldApprove ${record.wouldApprove}`,
    )
    if (stoppedBy !== null) {
      stopped = stoppedBy
      break
    }
    if (result.ok) {
      lastFailure = null
      continue
    }
    const kind = result.failure.kind
    if (SEAT_STOPS[kind] !== undefined) {
      stopped = SEAT_STOPS[kind]
      break
    }
    if (kind === lastFailure) {
      stopped = 'repeated_failure'
      break
    }
    lastFailure = kind
  }
  return { reviews, stopped }
}

export { ORDINARY_STUB }
