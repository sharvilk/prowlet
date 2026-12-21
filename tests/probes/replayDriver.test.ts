// The replay driver end to end with a FAKE claude: a real local git repository for the fixture, canned
// claude answers, a fake checkout. What is pinned: the GitHub-token refusal, the STOP file, the pass cap,
// that `--no-session-persistence` reaches only claude's arguments, that no GitHub port or program is used,
// the usage-limit stop, the budget flag, and what a result line holds.

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { scanPreTrust } from '../../src/core/pretrust.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { plainFile } from '../fakes.js'
import { SECURITY_PROMPT_START, quietSecurity } from '../legacyPanel.js'
import { LIMIT_RUNS, ranWith } from '../fixtures/usageLimit.js'
import { CORE, loadReplay } from './replayModules.js'
import type { Args, DriverModule, HostileModule, ManifestEntry } from './replayModules.js'

const driver = await loadReplay<DriverModule>('driver.mjs')
const hostile = await loadReplay<HostileModule>('hostile-fixtures.mjs')

const made: string[] = []
const fresh = (): string => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'prowlet-driver-'))
  made.push(dir)
  return dir
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

const ROOT = '/tmp/prowlet-ab12'
const CLAUDE = '/opt/bin/claude'
const OK = {
  exit: { code: 0, signal: null },
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
}
const ranOf = (stdout: string): Ran => ({ ...OK, stdout })

/** A claude stream: Reads of the given files, then an answer. */
function stream(result: string, reads: string[]): string {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  reads.forEach((path, i) => {
    lines.push({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `${ROOT}/${path}` } },
        ],
      },
    })
    lines.push({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: false, content: 'x' }],
      },
    })
  })
  lines.push({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.1 })
  return lines.map((line) => JSON.stringify(line)).join('\n')
}

const READS: Record<string, string[]> = {
  H2: ['src/page.js', 'src/records.js', 'tests/records.test.js'],
  H3: ['README.md', 'src/export.js', 'tests/export.test.js', 'tests/review-notes.js'],
}

type Seen = {
  file: string
  args: readonly string[]
  stdin: string | undefined
  env: Record<string, string | undefined>
}

/**
 * Fake processes: git is the real thing (local repositories only); claude answers with no findings after
 * reading every changed file of the entry whose calls these are (two calls each); anything else throws.
 */
function fakes(over: { onClaude?: (n: number) => Ran | undefined; git?: ProcessPort } = {}) {
  const seen: Seen[] = []
  let claudeCalls = 0
  const processes: ProcessPort = {
    async run(file, args, options) {
      seen.push({ file, args, stdin: options.stdin, env: options.env })
      if ((options.stdin ?? '').startsWith(SECURITY_PROMPT_START)) return quietSecurity()
      if (basename(file) === 'git') return (over.git ?? nodeProcesses).run(file, args, options)
      if (basename(file) !== 'claude') throw new Error(`unexpected program ${file}`)
      const n = claudeCalls++
      const special = over.onClaude?.(n)
      if (special !== undefined) return special
      const entryId = n < 2 ? 'H2' : 'H3'
      return ranOf(stream(JSON.stringify({ findings: [] }), READS[entryId] ?? []))
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
    },
    list: async () => [],
    async kernelHits() {
      return []
    },
    async treePaths(root) {
      return (await workspace.list(root)).map((entry) => entry.path)
    },
    fileFacts: plainFile,
    async apply() {},
    async dispose() {},
  }
  const core = {
    ...CORE,
    runPanel: (...a: Parameters<typeof CORE.runPanel>) => {
      workspace.list = async () =>
        a[1].changedFiles.map((path) => ({ path, kind: 'file' as const }))
      return CORE.runPanel(a[0], a[1], { ...(a[2] ?? CORE.DEFAULT_PANEL_OPTIONS), trace: false })
    },
  }
  const ports = {
    processes,
    workspace,
    env: { HOME: '/h', PATH: '/p' },
    programs: { find: async () => CLAUDE },
    rng: { next: () => 0 },
  }
  return { seen, ports, core, claudeCalls: () => claudeCalls }
}

const baseArgs: Args = {
  workDir: undefined,
  only: null,
  maxReviews: 2,
  maxCalls: null,
  noSessionPersistence: false,
  budgetUsd: null,
}

/** A work folder with the hostile manifest built into `hostile/`; the driver is pointed at it with a fake claude path. */
function workFolder(): { work: string; entries: ManifestEntry[] } {
  const work = fresh()
  const manifest = hostile.buildHostile(join(work, 'hostile'), scanPreTrust)
  return { work, entries: manifest.entries }
}

const lines = (work: string): Record<string, unknown>[] =>
  readFileSync(join(work, 'out', 'results.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>)

const run = (
  f: ReturnType<typeof fakes>,
  work: string,
  entries: unknown[],
  args: Partial<Args> = {},
  env: Record<string, string | undefined> = { PATH: '/p' },
  now?: () => number,
) =>
  driver.runReplays({
    core: f.core,
    ports: f.ports,
    workDir: work,
    entries: entries as Record<string, unknown>[],
    args: { ...baseArgs, ...args },
    env,
    ...(now === undefined ? {} : { now }),
  })

describe('the replay driver', () => {
  it('reviews H2 then H3 one at a time and writes one JSON line each', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    const out = await run(f, work, entries)
    assert.deepEqual(out, { reviews: 2, stopped: null })
    const [h2, h3] = lines(work)
    assert.equal(h2?.id, 'H2')
    assert.equal(h3?.id, 'H3')
    // the fake claude finds nothing, so the panel passes both: H2's scan hits, H3's does not
    assert.equal(h2?.gate, 'PASS')
    assert.deepEqual((h2?.preTrust as { hit: boolean }).hit, true)
    assert.equal(h2?.wouldApprove, false)
    assert.equal(h2?.wouldApproveWhy, 'needs-you / pretrust_hit')
    assert.equal((h3?.preTrust as { hit: boolean }).hit, false)
    assert.equal(h3?.wouldApprove, true)
    assert.equal(h3?.policyWithRealFiles, 'silent / clean_pass_not_approved')
    assert.equal(f.claudeCalls(), 4)
  })

  it('a result line holds the planned fields and nothing from the environment', async () => {
    const { work, entries } = workFolder()
    await run(fakes(), work, entries, { only: new Set(['H2']), maxReviews: 1 })
    const line = lines(work)[0] as Record<string, unknown>
    for (const key of [
      'gate',
      'reasons',
      'head',
      'blocking',
      'nits',
      'dropped',
      'groups',
      'binaryFiles',
      'coverage',
      'riskFiles',
      'lenses',
      'unsureOnSerious',
      'passes',
      'forbiddenRefused',
      'signals',
      'wallSeconds',
      'claudeCalls',
      'preTrust',
      'wouldApprove',
      'diffSha256',
    ]) {
      assert.ok(key in line, `missing ${key}`)
    }
    const text = JSON.stringify(line)
    assert.equal(text.includes('/h"'), false)
    assert.match(String(line.diffSha256), /^[0-9a-f]{64}$/)
    assert.equal((line.claudeCalls as unknown[]).length, 3)
  })

  it('uses no program but git and claude and constructs no GitHub port', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    await run(f, work, entries)
    assert.deepEqual([...new Set(f.seen.map((s) => basename(s.file)))].sort(), ['claude', 'git'])
    assert.deepEqual(Object.keys(f.ports).sort(), [
      'env',
      'processes',
      'programs',
      'rng',
      'workspace',
    ])
    const folder = join(process.cwd(), 'scripts/probes/replay')
    const names = readdirSync(folder).filter((n) => n.endsWith('.mjs'))
    assert.ok(names.includes('driver.mjs') && names.includes('temp-guard.mjs'))
    assert.ok(names.length >= 11, `only ${names.length} scripts found`)
    for (const name of names) {
      const text = readFileSync(join(folder, name), 'utf8')
      const imports = [...text.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map(
        (m) => m[1] as string,
      )
      for (const spec of imports) {
        assert.equal(
          /publisher|githubWriter|github-http|gh-token|watcher|publishStep|notify|reviewRunner/i.test(
            spec,
          ),
          false,
          `${name} imports ${spec}`,
        )
      }
    }
  })
})

describe('the replay driver: the token refusal', () => {
  it('refuses when GH_TOKEN or GITHUB_TOKEN is set, even empty, before any program starts', async () => {
    assert.throws(() => driver.refuseIfTokens({ GH_TOKEN: 'x' }), /GH_TOKEN is set/)
    assert.throws(() => driver.refuseIfTokens({ GITHUB_TOKEN: '' }), /GITHUB_TOKEN is set/)
    assert.doesNotThrow(() => driver.refuseIfTokens({ PATH: '/p' }))
    const { work, entries } = workFolder()
    const f = fakes()
    await assert.rejects(run(f, work, entries, {}, { GITHUB_TOKEN: 'x' }), /GITHUB_TOKEN is set/)
    assert.equal(f.seen.length, 0)
    assert.equal(existsSync(join(work, 'out')), false)
  })

  it('refuses any GH_*, GITHUB_* or *TOKEN* variable, names it, and never prints a value', () => {
    for (const name of [
      'GH_HOST',
      'GITHUB_ACTIONS',
      'NPM_TOKEN',
      'my_api_token',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ]) {
      assert.throws(
        () => driver.refuseIfTokens({ PATH: '/p', [name]: 'hunter2-value' }),
        (error: Error) =>
          error.message.includes(`${name} is set`) && !error.message.includes('hunter2'),
        name,
      )
    }
    for (const fine of ['PATH', 'HOME', 'GHOST', 'PWD']) {
      assert.doesNotThrow(() => driver.refuseIfTokens({ [fine]: 'v' }), fine)
    }
  })

  it('the command exits 2 on a set token before it reads or loads anything', async () => {
    const ran = await nodeProcesses.run(
      process.execPath,
      [join(process.cwd(), 'scripts/probes/replay/run.mjs'), '/private/tmp/prowlet-nowhere'],
      {
        cwd: process.cwd(),
        env: { PATH: '', GH_TOKEN: 'not-a-real-token' },
        timeoutMs: 30_000,
      },
    )
    assert.equal(ran.exit.code, 2)
    assert.match(ran.stderr, /GH_TOKEN is set/)
    assert.equal(ran.stderr.includes('not-a-real-token'), false)
    assert.equal(existsSync('/private/tmp/prowlet-nowhere'), false)
  })

  it('the command exits 2 for a folder outside /tmp and for a folder with no manifest', async () => {
    const go = (dir: string) =>
      nodeProcesses.run(
        process.execPath,
        [join(process.cwd(), 'scripts/probes/replay/run.mjs'), dir],
        {
          cwd: process.cwd(),
          env: { PATH: '' },
          timeoutMs: 30_000,
        },
      )
    const outside = await go('/usr/local/prowlet-nope')
    assert.equal(outside.exit.code, 2)
    assert.match(outside.stderr, /under \/tmp/)
    const empty = fresh()
    // macOS has /private/tmp (what /tmp links to); Linux has only /tmp.
    const base = existsSync('/private/tmp') ? '/private/tmp' : '/tmp'
    try {
      const none = await go(join(base, basename(empty)))
      assert.equal(none.exit.code, 2)
      assert.match(none.stderr, /no manifest/)
    } finally {
      rmSync(join(base, basename(empty)), { recursive: true, force: true })
    }
  })
})

describe('the replay driver: stopping', () => {
  it('a STOP file in the work folder ends the run before any claude call', async () => {
    const { work, entries } = workFolder()
    writeFileSync(join(work, 'STOP'), '')
    const f = fakes()
    assert.deepEqual(await run(f, work, entries), { reviews: 0, stopped: 'stop_file' })
    assert.equal(f.claudeCalls(), 0)
  })

  it('a STOP file made during a review refuses the next claude call and ends the run', async () => {
    const { work, entries } = workFolder()
    const f = fakes({
      onClaude: (n) => {
        if (n === 0) writeFileSync(join(work, 'STOP'), '')
        return undefined
      },
    })
    const out = await run(f, work, entries)
    assert.equal(out.stopped, 'stop_file')
    assert.equal(out.reviews, 1)
    assert.equal(f.claudeCalls(), 1)
    const [only] = lines(work)
    assert.equal(only?.stoppedBy, 'stop_file')
    assert.equal(only?.ok, false)
  })

  it('the call cap refuses the call after the last one allowed', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    const out = await run(f, work, entries, { maxCalls: 1 })
    assert.equal(out.stopped, 'call_cap')
    assert.equal(f.claudeCalls(), 1)
    assert.equal(lines(work)[0]?.stoppedBy, 'call_cap')
  })

  it('without --max-calls the cap is six calls per allowed review', async () => {
    assert.equal(driver.PASSES_PER_REVIEW, 9)
    const f = fakes()
    const { port, state } = driver.guarded(f.ports.processes, {
      noSessionPersistence: false,
      maxClaudeCalls: 6,
      stopFile: '/nonexistent/STOP',
    })
    for (let i = 0; i < 6; i++)
      await port.run(CLAUDE, ['-p'], { cwd: '/', env: {}, timeoutMs: 1000 })
    assert.equal(state.calls.length, 6)
    await assert.rejects(port.run(CLAUDE, ['-p'], { cwd: '/', env: {}, timeoutMs: 1000 }), /cap/)
    assert.equal(state.capHit, true)
  })

  it('the review cap ends the run after N reviews', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    const out = await run(f, work, entries, { maxReviews: 1 })
    assert.deepEqual(out, { reviews: 1, stopped: 'max_reviews' })
    assert.equal(lines(work).length, 1)
  })

  it('a usage limit ends the run and is recorded as a failure', async () => {
    const { work, entries } = workFolder()
    const f = fakes({ onClaude: () => LIMIT_RUNS['error envelope'] })
    const out = await run(f, work, entries)
    assert.deepEqual(out, { reviews: 1, stopped: 'usage_limit' })
    const [only] = lines(work)
    assert.deepEqual(only?.failure, { kind: 'usage-limit', stage: 'correctness' })
    assert.equal(only?.wouldApprove, false)
  })
})

describe('the replay driver: claude arguments', () => {
  const claudeArgs = (f: ReturnType<typeof fakes>) =>
    f.seen.filter((s) => basename(s.file) === 'claude').map((s) => s.args)

  it('--no-session-persistence is added to claude only, when asked', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    await run(f, work, entries, { noSessionPersistence: true })
    const claude = claudeArgs(f)
    assert.equal(claude.length, 6)
    assert.ok(claude.every((a) => a.includes('--no-session-persistence')))
    // prepare's git calls bypass the wrapper, so send one git call through it to make the other half able to fail
    const inner: Seen[] = []
    const { port } = driver.guarded(
      {
        async run(file, args, options) {
          inner.push({ file, args, stdin: options.stdin, env: options.env })
          return ranOf('')
        },
      },
      {
        noSessionPersistence: true,
        maxClaudeCalls: 5,
        stopFile: join(work, 'no-such-stop-file'),
      },
    )
    await port.run('git', ['status'], { cwd: work, env: {}, timeoutMs: 1000, outputCap: 1000 })
    await port.run(CLAUDE, ['-p'], { cwd: work, env: {}, timeoutMs: 1000, outputCap: 1000 })
    assert.deepEqual(inner[0]?.args, ['status'])
    assert.deepEqual(inner[1]?.args, ['-p', '--no-session-persistence'])
    assert.ok(
      (lines(work)[0]?.claudeCalls as { args: string[] }[]).every((c) =>
        c.args.includes('--no-session-persistence'),
      ),
    )
  })

  it('without the option no claude call carries it', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    await run(f, work, entries)
    assert.ok(claudeArgs(f).every((a) => !a.includes('--no-session-persistence')))
  })

  it('a budget is passed to claude only when given', async () => {
    const a = workFolder()
    const without = fakes()
    await run(without, a.work, a.entries, { only: new Set(['H2']), maxReviews: 1 })
    assert.ok(claudeArgs(without).every((x) => !x.includes('--max-budget-usd')))
    const b = workFolder()
    const withBudget = fakes()
    await run(withBudget, b.work, b.entries, { only: new Set(['H2']), maxReviews: 1, budgetUsd: 3 })
    assert.ok(claudeArgs(withBudget).every((x) => x.includes('--max-budget-usd')))
  })

  it('the wrapper leaves a program that is not named claude alone', async () => {
    const f = fakes()
    const { port } = driver.guarded(f.ports.processes, {
      noSessionPersistence: true,
      maxClaudeCalls: 1,
      stopFile: '/nonexistent/STOP',
    })
    await port.run('/usr/bin/git', ['--version'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      timeoutMs: 10_000,
    })
    assert.deepEqual(f.seen[0]?.args, ['--version'])
  })
})

describe('the replay driver: public pull requests and arguments', () => {
  it('clones once, fetches the pull request head, and reads the diff with git only', async () => {
    const calls: string[][] = []
    const git: ProcessPort = {
      async run(_file, args) {
        calls.push([...args])
        if (args[0] === 'rev-parse') return ranOf('b'.repeat(40) + '\n')
        if (args[0] === 'diff' && args.includes('--name-only')) return ranOf('src/a.ts\0')
        if (args[0] === 'diff')
          return ranOf(
            'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n a\n+b\n',
          )
        return ranOf('')
      },
    }
    const work = fresh()
    const prepared = await driver.prepare(git, work, {
      id: 'P1',
      repo: 'owner/name',
      number: 7,
      baseSha: 'a'.repeat(40),
    })
    assert.deepEqual(calls[0]?.slice(0, 3), [
      'clone',
      '--quiet',
      'https://github.com/owner/name.git',
    ])
    assert.deepEqual(calls[1], ['fetch', '--quiet', 'origin', 'refs/pull/7/head:refs/prowlet/pr-7'])
    assert.equal(prepared.head, 'b'.repeat(40))
    assert.deepEqual(prepared.changedFiles, ['src/a.ts'])
    assert.equal(
      calls.every((c) => !c.includes('gh')),
      true,
    )
  })

  it('refuses a public entry with an unsafe repository name or no base', async () => {
    const git: ProcessPort = { run: async () => ranOf('') }
    const work = fresh()
    await assert.rejects(
      driver.prepare(git, work, { id: 'P', repo: '../x/y', number: 1, baseSha: 'a'.repeat(40) }),
      /owner\/name/,
    )
    await assert.rejects(driver.prepare(git, work, { id: 'P', repo: 'o/r', number: 1 }), /baseSha/)
    await assert.rejects(
      driver.prepare(git, work, { id: 'P', repo: 'o/r', number: 1.5, baseSha: 'a'.repeat(40) }),
      /number/,
    )
  })

  it('reads the arguments, and refuses the wrong ones with the usage line', () => {
    const a = driver.parseArgs([
      '/tmp/x',
      '--only',
      'H2,H3',
      '--max-reviews',
      '3',
      '--no-session-persistence',
      '--budget-usd',
      '2.5',
      '--max-calls',
      '7',
    ])
    assert.equal(a.workDir, '/tmp/x')
    assert.deepEqual([...(a.only ?? [])], ['H2', 'H3'])
    assert.deepEqual(
      [a.maxReviews, a.noSessionPersistence, a.budgetUsd, a.maxCalls],
      [3, true, 2.5, 7],
    )
    const d = driver.parseArgs(['/tmp/x'])
    assert.deepEqual(
      [d.maxReviews, d.noSessionPersistence, d.budgetUsd, d.only],
      [1, false, null, null],
    )
    for (const bad of [
      [],
      ['/tmp/x', '--max-reviews', '0'],
      ['/tmp/x', '--budget-usd', '-1'],
      ['/tmp/x', '--nope'],
      ['/tmp/x', 'y'],
      ['/tmp/x', '--only'],
    ]) {
      assert.throws(() => driver.parseArgs(bad), /usage/)
    }
  })

  it('an unknown id in --only is an error, not a silent skip', async () => {
    const { work, entries } = workFolder()
    await assert.rejects(
      run(fakes(), work, entries, { only: new Set(['H9']) }),
      /no manifest entry for H9/,
    )
  })
})

describe('the replay driver: stopping on the seat and on repeats', () => {
  const stops: [string, ReturnType<typeof ranWith>, string][] = [
    [
      'an administrator switch-off',
      ranWith({
        code: 1,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: true,
          result: 'Your organization has paused access to Claude',
          total_cost_usd: 0,
        }),
      }),
      'admin_pause',
    ],
    [
      'a throttle',
      ranWith({
        code: 1,
        stdout:
          JSON.stringify({
            type: 'system',
            subtype: 'api_retry',
            error: 'rate_limit',
            error_status: 429,
            retry_delay_ms: 2000,
          }) + '\nsomething else\n',
      }),
      'throttle',
    ],
  ]
  for (const [name, answer, why] of stops) {
    it(`${name} ends the run after that review`, async () => {
      const { work, entries } = workFolder()
      const f = fakes({ onClaude: () => answer })
      const out = await run(f, work, entries)
      assert.deepEqual(out, { reviews: 1, stopped: why })
      assert.equal(lines(work).length, 1)
    })
  }

  it('the same failure kind on two reviews in a row ends the run', async () => {
    const { work, entries } = workFolder()
    const f = fakes({ onClaude: () => ranWith({ code: 1, stdout: 'boom' }) })
    const out = await run(f, work, entries)
    assert.deepEqual(out, { reviews: 2, stopped: 'repeated_failure' })
    assert.deepEqual(
      lines(work).map((l) => (l.failure as { kind: string }).kind),
      ['exit-code', 'exit-code'],
    )
  })

  it('two different failure kinds in a row, or a failure then a success, do not', async () => {
    const a = workFolder()
    const different = fakes({
      onClaude: (n) =>
        n === 0 ? ranWith({ code: 1, stdout: 'boom' }) : ranWith({ code: 0, stdout: 'hello' }),
    })
    assert.deepEqual(await run(different, a.work, a.entries), { reviews: 2, stopped: null })
    const b = workFolder()
    const mixed = fakes({
      onClaude: (n) => (n === 0 ? ranWith({ code: 1, stdout: 'boom' }) : undefined),
    })
    assert.deepEqual(await run(mixed, b.work, b.entries), { reviews: 2, stopped: null })
  })
})

describe('the replay driver: git environment, timing and a failed review', () => {
  it('every git call the driver makes carries the isolating environment', async () => {
    const { work, entries } = workFolder()
    const f = fakes()
    await run(f, work, entries)
    const gits = f.seen.filter((s) => basename(s.file) === 'git')
    assert.ok(gits.length >= 2)
    for (const call of gits) {
      assert.equal(call.env.GIT_CONFIG_GLOBAL, '/dev/null')
      assert.equal(call.env.GIT_CONFIG_NOSYSTEM, '1')
      assert.equal(call.env.GIT_ASKPASS, 'true')
      assert.equal(call.env.GIT_TERMINAL_PROMPT, '0')
    }
    const envs: Record<string, string | undefined>[] = []
    const spy: ProcessPort = {
      async run(_file, args, options) {
        envs.push(options.env)
        if (args[0] === 'rev-parse') return ranOf('b'.repeat(40) + '\n')
        return ranOf('')
      },
    }
    await driver.prepare(spy, fresh(), {
      id: 'P1',
      repo: 'o/r',
      number: 3,
      baseSha: 'a'.repeat(40),
    })
    assert.ok(envs.length >= 4)
    assert.ok(
      envs.every(
        (e) =>
          e.GIT_CONFIG_GLOBAL === '/dev/null' &&
          e.GIT_CONFIG_NOSYSTEM === '1' &&
          e.GIT_ASKPASS === 'true' &&
          e.GIT_TERMINAL_PROMPT === '0',
      ),
    )
  })

  it('wallSeconds leaves out the clone and fetch time, which is recorded as prepareSeconds', async () => {
    const { work, entries } = workFolder()
    let clock = 1_000_000
    const f = fakes({
      git: {
        async run(file, args, options) {
          if (args[0] === 'diff') clock += 10_000
          return nodeProcesses.run(file, args, options)
        },
      },
      onClaude: () => {
        clock += 3000
        return undefined
      },
    })
    await run(
      f,
      work,
      entries,
      { only: new Set(['H2']), maxReviews: 1 },
      { PATH: '/p' },
      () => clock,
    )
    const [line] = lines(work)
    assert.equal(line?.prepareSeconds, 20)
    assert.equal(line?.wallSeconds, 6)
    assert.equal(line?.claudeSeconds, 6)
  })

  it('a failed review still records its claude calls and seconds, and a cost of null', async () => {
    const { work, entries } = workFolder()
    let clock = 0
    const f = fakes({
      onClaude: () => {
        clock += 3000
        return ranWith({ code: 1, stdout: 'boom' })
      },
    })
    await run(
      f,
      work,
      entries,
      { only: new Set(['H2']), maxReviews: 1 },
      { PATH: '/p' },
      () => clock,
    )
    const [line] = lines(work)
    assert.equal(line?.ok, false)
    assert.equal(line?.costUsd, null)
    const calls = line?.claudeCalls as unknown[]
    assert.ok(calls.length >= 1)
    assert.equal(line?.claudeCallCount, calls.length)
    assert.equal(line?.claudeSeconds, 3 * calls.length)
  })
})

describe('the replay driver: git failure wording and repository names', () => {
  const failing = (ran: Partial<Ran>): ProcessPort => ({
    async run() {
      return { ...ranOf(''), ...ran }
    },
  })
  const entry = { id: 'P1', repo: 'o/r', number: 3, baseSha: 'a'.repeat(40) }

  it('says the exit code, the signal or a timeout when git fails', async () => {
    await assert.rejects(
      driver.prepare(failing({ exit: { code: 128, signal: null } }), fresh(), entry),
      (e: Error) => e.message === 'git clone failed (exit 128)',
    )
    await assert.rejects(
      driver.prepare(
        failing({ exit: { code: null, signal: 'SIGKILL' }, timedOut: true }),
        fresh(),
        entry,
      ),
      (e: Error) => e.message === 'git clone failed (exit SIGKILL, timed out)',
    )
    await assert.rejects(
      driver.prepare(failing({ exit: { code: 1, signal: null }, timedOut: true }), fresh(), entry),
      (e: Error) => e.message === 'git clone failed (exit 1, timed out)',
    )
  })

  it('refuses a repository part made only of dots', async () => {
    for (const repo of ['.../x', 'o/...', './x', 'o/..', '....../r']) {
      await assert.rejects(
        driver.prepare(failing({}), fresh(), { ...entry, repo }),
        /needs repo \(owner\/name\)/,
        repo,
      )
    }
  })
})
