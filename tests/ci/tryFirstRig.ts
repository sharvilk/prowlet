// A temporary clone with a bare repository as its origin and a stand-in `gh` on PATH, for the tests of `pnpm push` and
// of the pre-push hook. git is the real one; only GitHub is played, from answers captured from the public repository
// (tests/fixtures/try-first/).

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { nodeProcesses } from '../../src/ports/process.js'

export const ROOT = join(import.meta.dirname, '..', '..', '..')
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'try-first')
export const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

export type Job = { name: string; conclusion: string; databaseId: number; steps: unknown[] }
export type View = {
  status: string
  conclusion: string
  attempt: number
  url: string
  jobs: Job[]
}
export const view = (name: 'green' | 'red'): View => JSON.parse(fixture(`run-${name}.json`)) as View

export type Listed = number | { id: number; status?: string; headSha?: string; headBranch?: string }
export type Scenario = {
  /** check-runs answers, in turn, the last one repeating: green, red, none, down, garbage */
  checks?: string[]
  /** `run list` answers: the runs listed, as ids of this commit's finished runs on this branch or with what differs */
  lists?: (Listed[] | 'down')[]
  /** `run view` answers: a run, 'down', 'garbage', or a signal the stand-in sends to the script that asked */
  views?: (View | 'down' | 'garbage' | 'SIGHUP' | 'SIGINT' | 'SIGTERM')[]
  prs?: { url: string; isCrossRepository: boolean }[]
  /** a shell command run in the clone before the first `run view` answer */
  meanwhile?: string
}

const GH = `
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const dir = process.env.FAKE_GH
const args = process.argv.slice(2)
const s = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'))
const f = (name) => fs.readFileSync(path.join(process.env.FIXTURES, name), 'utf8')
const calls = path.join(dir, 'calls')
const kindOf = (words) => words[0] === 'api' ? 'checks' : words.includes('--log') ? 'log' : words[0] + ' ' + words[1]
const before = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\\n').filter(Boolean) : []
fs.appendFileSync(calls, args.join(' ') + '\\n')
const kind = kindOf(args)
const nth = before.filter((line) => kindOf(line.split(' ')) === kind).length
const pick = (list) => list[Math.min(nth, list.length - 1)]
const down = () => { process.stderr.write('error connecting to api.github.com\\n'); process.exit(1) }
const say = (text) => process.stdout.write(text)
if (kind === 'checks') {
  const answer = pick(s.checks ?? ['none'])
  if (answer === 'down') down()
  if (answer === 'garbage') say('<html>')
  else if (answer === 'none') {
    say(f('check-runs-unknown.json'))
    process.stderr.write(f('check-runs-unknown.stderr'))
    process.exitCode = 1
  } else say(f('check-runs-' + answer + '.json'))
} else if (kind === 'run list') {
  const answer = pick(s.lists ?? [[], [7]])
  if (answer === 'down') down()
  const headBranch = args[args.indexOf('--branch') + 1]
  const headSha = cp.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const real = JSON.parse(f('run-list.json'))[0]
  const listed = (one) => {
    const { id, ...over } = typeof one === 'number' ? { id: one } : one
    return { ...real, databaseId: id, headSha, headBranch, event: 'workflow_dispatch', ...over }
  }
  say(JSON.stringify(answer.map(listed)))
} else if (kind === 'run view') {
  if (nth === 0 && s.meanwhile) cp.execSync(s.meanwhile, { stdio: 'ignore' })
  const answer = pick(s.views)
  if (answer === 'down') down()
  if (answer === 'garbage') say('{"status":1}')
  else if (typeof answer === 'string') {
    process.kill(process.ppid, answer)
    setTimeout(() => process.exit(1), 5000)
  } else say(JSON.stringify(answer))
} else if (kind === 'log') {
  const job = args[args.indexOf('--job') + 1]
  say(f(job === '159700366826' ? 'job-node22.log' : 'job-node24.log'))
} else if (kind === 'pr list') {
  say(JSON.stringify(s.prs ?? []))
} else {
  process.stderr.write('unexpected: ' + args.join(' ') + '\\n')
  process.exit(9)
}
`

export type Result = { code: number | null; out: string }

export type Rig = {
  dir: string
  clone: string
  origin: string
  env: Record<string, string>
  git: (...args: string[]) => Promise<string>
  /** runs git and reports how it ended instead of throwing */
  tried: (...args: string[]) => Promise<Result>
  commit: (file: string) => Promise<string>
  /** the commit origin's branch points at, or '' */
  there: (branch: string) => Promise<string>
  branches: () => Promise<string>
  play: (scenario: Scenario) => void
  calls: () => string[]
  push: (env?: Record<string, string>, args?: string[]) => Promise<Result>
  close: () => void
}

/** A clone on `feature/x`, one commit ahead of origin's main. */
export async function rig(): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'prowlet-try-first-'))
  const clone = join(dir, 'clone')
  const origin = join(dir, 'origin.git')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  mkdirSync(clone)
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\n${GH}`, { mode: 0o755 })
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    HOME: dir,
    FAKE_GH: dir,
    FIXTURES,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'a',
    GIT_AUTHOR_EMAIL: 'a@example.invalid',
    GIT_COMMITTER_NAME: 'a',
    GIT_COMMITTER_EMAIL: 'a@example.invalid',
    PROWLET_PUSH_POLL_MS: '20',
    PROWLET_PUSH_LIMIT_MS: '20000',
    PROWLET_PUSH_START_MS: '10000',
    PROWLET_PUSH_AGAIN_MS: '20',
    PROWLET_PUSH_SETTLE_MS: '20',
  }
  const ran = async (file: string, args: string[], over = {}): Promise<Result> => {
    const result = await nodeProcesses.run(file, args, {
      cwd: clone,
      env: { ...env, ...over },
      timeoutMs: 40_000,
    })
    return { code: result.exit.code, out: `${result.stdout}${result.stderr}` }
  }
  const git = async (...args: string[]): Promise<string> => {
    const result = await ran('git', args)
    if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.out}`)
    return result.out.trim()
  }
  const commit = async (file: string): Promise<string> => {
    writeFileSync(join(clone, file), `${file}\n`)
    await git('add', file)
    await git('commit', '-qm', file)
    return git('rev-parse', 'HEAD')
  }
  await git('init', '-q', '--bare', '-b', 'main', origin)
  await git('init', '-q', '-b', 'main')
  await git('config', 'remote.origin.url', 'https://github.com/acme/api.git')
  await git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
  await git('config', `url.${origin}.insteadOf`, 'https://github.com/acme/api.git')
  await commit('one')
  await git('push', '-q', 'origin', 'main')
  await git('switch', '-qc', 'feature/x')
  await commit('two')
  const self: Rig = {
    dir,
    clone,
    origin,
    env,
    git,
    tried: (...args) => ran('git', args),
    commit,
    there: async (branch) =>
      (await git('ls-remote', 'origin', `refs/heads/${branch}`)).split('\t')[0] ?? '',
    branches: async () =>
      (await git('ls-remote', '--heads', 'origin'))
        .split('\n')
        .map((line) => line.split('refs/heads/')[1])
        .sort()
        .join(' '),
    play: (scenario) => {
      writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scenario))
      rmSync(join(dir, 'calls'), { force: true })
    },
    calls: () => {
      try {
        return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')
      } catch {
        return []
      }
    },
    push: (over, args = []) =>
      ran(process.execPath, [join(ROOT, 'scripts', 'push.mjs'), ...args], over),
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
  self.play({})
  return self
}
