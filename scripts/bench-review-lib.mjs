// The pieces of bench-review.mjs that need no `claude`: the command line, the guard that keeps the run off GitHub
// and off every write outside its own scratch folder, the pull request request read from a local repository, and
// the report. The product's functions and ports come in as arguments, so the tests run this against src/ with fakes.

import { basename } from 'node:path'

export const USAGE =
  'usage: bench-review.mjs --repo PATH --base SHA --head SHA --pr-text FILE [--no-trace] [--budget-usd X] [--model NAME] [--trace-model NAME]'

const SHA = /^[0-9a-f]{7,40}$/
const TOKEN_VARIABLE = /^(GH_|GITHUB_)|TOKEN/i

/** What the run refuses: a refusal always ends the run, it is never skipped. */
export class Refused extends Error {}

export function parseArgs(argv) {
  const flags = new Set(['--no-trace'])
  const valued = new Set([
    '--repo',
    '--base',
    '--head',
    '--pr-text',
    '--budget-usd',
    '--model',
    '--trace-model',
  ])
  const got = new Map()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (flags.has(arg)) {
      if (got.has(arg)) throw new Refused(`${arg} was given twice`)
      got.set(arg, true)
    } else if (valued.has(arg)) {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--') || got.has(arg))
        throw new Refused(`${arg} needs one value, given once`)
      got.set(arg, value)
    } else throw new Refused(`unknown argument ${arg}`)
  }
  for (const need of ['--repo', '--base', '--head', '--pr-text']) {
    if (!got.has(need)) throw new Refused(`${need} is required`)
  }
  for (const key of ['--base', '--head']) {
    if (!SHA.test(got.get(key)))
      throw new Refused(`${key} must be a commit sha of 7 to 40 hex digits`)
  }
  const budget = got.has('--budget-usd') ? Number(got.get('--budget-usd')) : null
  if (budget !== null && !(Number.isFinite(budget) && budget > 0))
    throw new Refused('--budget-usd must be a number above 0')
  return {
    repo: got.get('--repo'),
    base: got.get('--base'),
    head: got.get('--head'),
    prText: got.get('--pr-text'),
    trace: !got.has('--no-trace'),
    budgetUsd: budget,
    model: got.get('--model') ?? null,
    traceModel: got.get('--trace-model') ?? null,
  }
}

/** The run is refused when the environment holds a GitHub login: nothing here may reach GitHub. */
export function assertNoGithubCredentials(env) {
  const set = Object.keys(env).filter((key) => TOKEN_VARIABLE.test(key) && env[key])
  if (set.length > 0)
    throw new Refused('a GH_, GITHUB_ or *TOKEN* variable is set; unset it for a bench run')
}

/** The title is the first line; the body is what follows the first blank line. */
export function readPullText(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const title = (lines[0] ?? '').trim()
  if (title === '')
    throw new Refused('the first line of the pull request text file is the title and is empty')
  const body = lines.slice(1).join('\n').replace(/^\n+/, '').trimEnd()
  return { title, body }
}

// Subcommands that reach another repository, a remote or a credential store. git commands that only read, and
// the workspace's own commands in its scratch folder, are the rest.
const GIT_REACHING = new Set([
  'push',
  'fetch',
  'pull',
  'clone',
  'remote',
  'ls-remote',
  'submodule',
  'credential',
  'send-pack',
  'receive-pack',
  'http-fetch',
  'http-push',
  'archive',
  'bundle',
  'daemon',
  'request-pull',
  'svn',
])
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i

/** The git subcommand of an argument list: the first word that is not an option or an option's value. */
export function gitSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i])
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      i++
      continue
    }
    if (arg.startsWith('-')) continue
    return arg
  }
  return null
}

/**
 * The only door to a program. `claude` runs as the service runs it; `git` runs unless it names a remote or a
 * subcommand that can reach one; any other program (`gh`, `curl`, a shell) is refused before it starts. Each claude
 * call is recorded with its arguments and how long it took.
 */
export function guarded(inner, { now = Date.now } = {}) {
  const calls = []
  const port = {
    async run(file, args, options) {
      const name = basename(file)
      if (name === 'claude') {
        const call = { args: [...args], startedAtMs: now(), seconds: 0 }
        calls.push(call)
        try {
          return await inner.run(file, args, options)
        } finally {
          call.seconds = Math.round((now() - call.startedAtMs) / 100) / 10
        }
      }
      if (name !== 'git')
        throw new Refused(`refusing to start ${name}: a bench run starts only git and claude`)
      const sub = gitSubcommand(args)
      if (sub !== null && GIT_REACHING.has(sub))
        throw new Refused(`refusing git ${sub}: it can reach a remote`)
      if (args.some((arg) => URL_LIKE.test(String(arg))))
        throw new Refused('refusing a git call that names a URL')
      return inner.run(file, args, options)
    },
  }
  return { port, calls }
}

/** One git read in the repository, as text; a failure ends the run. */
async function read(port, repo, args, env) {
  const ran = await port.run('git', ['-C', repo, ...args], {
    cwd: repo,
    env,
    timeoutMs: 120_000,
    outputCap: 256 * 1024 * 1024,
  })
  if (ran.exit.code !== 0)
    throw new Error(`git ${args[0]} failed: ${ran.stderr.trim().split('\n')[0] ?? ''}`)
  return ran.stdout
}

/** The pull request's request for the panel, from a local repository (bare or not) and two commits. */
export async function buildRequest(port, args, pullText, env) {
  const full = async (sha) =>
    (await read(port, args.repo, ['rev-parse', '--verify', `${sha}^{commit}`], env)).trim()
  const base = await full(args.base)
  const head = await full(args.head)
  const range = `${base}...${head}`
  const diff = await read(
    port,
    args.repo,
    ['diff', '--no-color', '--no-ext-diff', '--no-textconv', range, '--'],
    env,
  )
  const names = await read(
    port,
    args.repo,
    ['diff', '--name-only', '-z', '--no-color', '--no-ext-diff', '--no-textconv', range, '--'],
    env,
  )
  const messages = await read(
    port,
    args.repo,
    ['log', '--reverse', '--format=%B%x00', `${base}..${head}`],
    env,
  )
  const { title, body } = pullText
  return {
    base,
    request: {
      repoDir: args.repo,
      commit: head,
      title,
      body,
      commitMessages: messages
        .split('\0')
        .map((message) => message.trim())
        .filter((message) => message !== ''),
      diff,
      changedFiles: names.split('\0').filter((path) => path !== ''),
    },
  }
}

const modelOf = (call, usage) => {
  const at = call?.args.indexOf('--model') ?? -1
  if (at >= 0) return call.args[at + 1]
  return usage?.models?.[0]?.model ?? null
}

/** The one JSON document the run prints. */
export function report({ base, result, calls, seconds }) {
  if (!result.ok) {
    return { ok: false, stage: result.stage, failure: result.failure, seconds }
  }
  const { panel } = result
  const usage = result.passUsage ?? []
  const everyFinding = [...panel.blocking, ...panel.nits, ...panel.dropped]
  const status = (finding) =>
    panel.blocking.includes(finding) ? 'blocking' : panel.nits.includes(finding) ? 'nit' : 'dropped'
  return {
    ok: true,
    base,
    head: panel.head,
    gate: panel.gate,
    reasons: panel.reasons,
    seconds,
    costUsd: panel.costUsd,
    findings: everyFinding.map((finding) => ({
      id: finding.id,
      status: status(finding),
      lens: finding.lens,
      severity: finding.severity,
      lensSeverity: finding.lensSeverity,
      category: finding.category,
      path: finding.path,
      line: finding.line,
      endLine: finding.endLine ?? null,
      title: finding.title,
      body: finding.body,
      verdict: finding.verdict,
      verifierReason: finding.verifierReason,
      lowered: finding.lowered,
      examiner: finding.examiner === null ? null : finding.examiner.stance,
    })),
    passes: panel.passRecords.map((record, index) => ({
      lens: record.pass,
      model: modelOf(calls[index], usage[index]?.usage),
      readCalls: record.readCalls,
      costUsd: record.costUsd,
      seconds: calls[index]?.seconds ?? null,
    })),
    lenses: panel.lenses,
    coverage: {
      filesNotRead: panel.coverage.filesNotRead,
      filesCovered: panel.coverage.filesCovered,
    },
  }
}
