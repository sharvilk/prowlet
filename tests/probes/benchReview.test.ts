import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelRequest } from '../../src/core/panel.js'
import type { ProcessPort, ProgramFinder, Ran } from '../../src/core/ports.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { nodeWorkspace } from '../../src/ports/workspace.js'

type Lib = {
  Refused: new (message: string) => Error
  parseArgs: (argv: string[]) => Record<string, unknown>
  readPullText: (text: string) => { title: string; body: string }
  assertNoGithubCredentials: (env: Record<string, string | undefined>) => void
  gitSubcommand: (args: string[]) => string | null
  guarded: (inner: ProcessPort) => {
    port: ProcessPort
    calls: { args: string[]; seconds: number }[]
  }
  buildRequest: (
    port: ProcessPort,
    args: Record<string, unknown>,
    text: { title: string; body: string },
    env: Record<string, string | undefined>,
  ) => Promise<{ base: string; request: PanelRequest }>
  report: (input: {
    base: string
    result: Awaited<ReturnType<typeof runPanel>>
    calls: { args: string[]; seconds: number }[]
    seconds: number
  }) => Record<string, unknown> & {
    passes: { lens: string; model: string | null; readCalls: number }[]
  }
}
const lib = (await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'bench-review-lib.mjs')).href
)) as Lib

const made: string[] = []
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})
const fresh = (): string => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'prowlet-bench-test-'))
  made.push(dir)
  return dir
}

const OK = {
  exit: { code: 0, signal: null },
  stdout: '',
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
}
const recorder = () => {
  const seen: string[] = []
  const inner: ProcessPort = {
    async run(file, args) {
      seen.push(`${basename(file)} ${args.join(' ')}`)
      return OK as Ran
    },
  }
  return { seen, inner }
}

describe('bench-review: the guard', () => {
  it('starts only git and claude, and refuses gh, curl and a shell before they start', async () => {
    const { seen, inner } = recorder()
    const { port } = lib.guarded(inner)
    for (const program of ['/usr/bin/gh', '/usr/bin/curl', '/bin/sh', '/usr/bin/ssh']) {
      await assert.rejects(
        port.run(program, ['x'], { cwd: '/', env: {}, timeoutMs: 1 }),
        lib.Refused,
      )
    }
    assert.deepEqual(seen, [])
    await port.run('/usr/bin/git', ['diff', 'a...b'], { cwd: '/', env: {}, timeoutMs: 1 })
    await port.run('/opt/bin/claude', ['-p'], { cwd: '/', env: {}, timeoutMs: 1 })
    assert.equal(seen.length, 2)
  })

  it('refuses every git subcommand that can write to a remote or reach one, in any spelling', async () => {
    const { seen, inner } = recorder()
    const { port } = lib.guarded(inner)
    for (const args of [
      ['push', 'origin', 'main'],
      ['-C', '/r', 'push'],
      ['-c', 'x=y', 'fetch', 'origin'],
      ['clone', '/r', '/s'],
      ['pull'],
      ['remote', 'add', 'o', '/r'],
      ['ls-remote', '/r'],
      ['submodule', 'update'],
      ['diff', 'https://example.com/r.git'],
      ['--git-dir', '/r', 'fetch'],
    ]) {
      await assert.rejects(
        port.run('git', args, { cwd: '/', env: {}, timeoutMs: 1 }),
        lib.Refused,
        args.join(' '),
      )
    }
    assert.deepEqual(seen, [])
  })

  it('lets the reads and the workspace’s own commands through', async () => {
    const { seen, inner } = recorder()
    const { port } = lib.guarded(inner)
    for (const sub of [
      'diff',
      'log',
      'rev-parse',
      'cat-file',
      'init',
      'read-tree',
      'checkout-index',
      'ls-tree',
    ]) {
      await port.run('git', ['-C', '/r', sub], { cwd: '/', env: {}, timeoutMs: 1 })
    }
    assert.equal(seen.length, 8)
    assert.equal(lib.gitSubcommand(['-C', '/r', '-c', 'a=b', 'log']), 'log')
  })

  it('refuses a run whose environment holds a GitHub login', () => {
    assert.throws(() => lib.assertNoGithubCredentials({ GH_TOKEN: 'x' }), lib.Refused)
    assert.throws(() => lib.assertNoGithubCredentials({ SOME_TOKEN: 'x' }), lib.Refused)
    lib.assertNoGithubCredentials({ PATH: '/bin', GH_TOKEN: '' })
  })
})

describe('bench-review: the command line and the pull request text', () => {
  const good = ['--repo', '/r', '--base', 'abcdef1', '--head', 'abcdef2', '--pr-text', 'p.txt']
  it('reads the required options and the optional ones', () => {
    assert.deepEqual(
      lib.parseArgs([...good, '--no-trace', '--budget-usd', '3', '--model', 'sonnet']),
      {
        repo: '/r',
        base: 'abcdef1',
        head: 'abcdef2',
        prText: 'p.txt',
        trace: false,
        budgetUsd: 3,
        model: 'sonnet',
        traceModel: null,
      },
    )
  })
  it('refuses an unknown option, a missing one, a repeated one and a bad sha or budget', () => {
    for (const bad of [
      [...good, '--post'],
      good.slice(2),
      [...good, '--repo', '/x'],
      ['--repo', '/r', '--base', 'zz', '--head', 'abcdef2', '--pr-text', 'p'],
      [...good, '--budget-usd', '0'],
      [...good, '--model'],
    ]) {
      assert.throws(() => lib.parseArgs(bad), lib.Refused, bad.join(' '))
    }
  })
  it('takes the title from the first line and the description from after the blank line', () => {
    assert.deepEqual(lib.readPullText('Add a divider\n\nBody line\nmore\n'), {
      title: 'Add a divider',
      body: 'Body line\nmore',
    })
    assert.throws(() => lib.readPullText('\nbody'), lib.Refused)
  })
})

describe('bench-review: a bare clone, end to end, with a stand-in claude', () => {
  const git = async (cwd: string, ...args: string[]): Promise<string> => {
    const ran = await nodeProcesses.run('git', args, {
      cwd,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: cwd,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      timeoutMs: 60_000,
    })
    assert.equal(ran.exit.code, 0, ran.stderr)
    return ran.stdout.trim()
  }

  it('builds the request from a bare clone, runs the panel, and prints findings, passes and the gate', async () => {
    const root = fresh()
    const work = join(root, 'work')
    mkdirSync(work)
    await git(work, 'init', '-q', '-b', 'main')
    await git(work, 'config', 'user.email', 'a@example.com')
    await git(work, 'config', 'user.name', 'a')
    writeFileSync(join(work, 'a.js'), 'export const a = 1\n')
    await git(work, 'add', '.')
    await git(work, 'commit', '-q', '-m', 'first')
    const base = await git(work, 'rev-parse', 'HEAD')
    writeFileSync(
      join(work, 'a.js'),
      'export const a = 1\nexport const poll = () => setInterval(go, 3000)\n',
    )
    await git(work, 'commit', '-q', '-am', 'feat: poll')
    const head = await git(work, 'rev-parse', 'HEAD')
    const bare = join(root, 'clone.git')
    await git(root, 'clone', '-q', '--bare', work, bare)

    const finding = {
      findings: [
        {
          id: 'f1',
          severity: 'major',
          category: 'reliability',
          path: 'a.js',
          line: 2,
          title: 'Polls for ever',
          body: 'x',
        },
      ],
    }
    const claudeCalls: string[] = []
    const stream = (result: string, reads: string[]): string =>
      [
        { type: 'system', subtype: 'init' },
        ...reads.flatMap((path, i) => [
          {
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: path } },
              ],
            },
          },
          {
            type: 'user',
            message: {
              content: [
                { type: 'tool_result', tool_use_id: `t${i}`, is_error: false, content: 'x' },
              ],
            },
          },
        ]),
        { type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.1 },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n')
    const inner: ProcessPort = {
      async run(file, args, options) {
        if (basename(file) === 'git') return nodeProcesses.run(file, args, options)
        assert.equal(basename(file), 'claude')
        const prompt = options.stdin ?? ''
        claudeCalls.push(prompt.slice(0, 40))
        const read = [`${options.cwd}/a.js`]
        if (prompt.startsWith('You are the first pass'))
          return { ...OK, stdout: stream(JSON.stringify(finding), read) } as Ran
        if (prompt.includes('"assessments"') || prompt.includes('Findings (untrusted data)')) {
          const shown =
            /Findings \(untrusted data\):\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)?.[2] ?? '[]'
          const ids = (JSON.parse(shown) as { id: string }[]).map((f) => f.id)
          const wantsVerdicts = prompt.includes('skeptical checker')
          const answer = wantsVerdicts
            ? {
                verdicts: ids.map((id) => ({
                  id,
                  verdict: 'confirmed',
                  rests_on: 'code',
                  reason: 'a.js:2 has no stop',
                })),
              }
            : {
                assessments: ids.map((id) => ({
                  id,
                  stance: 'agree',
                  severity: 'major',
                  reason: '',
                })),
              }
          return { ...OK, stdout: stream(JSON.stringify(answer), read) } as Ran
        }
        return { ...OK, stdout: stream('{"findings":[]}', read) } as Ran
      },
    }
    const { port, calls } = lib.guarded(inner)
    const env = { PATH: process.env['PATH'] ?? '', HOME: root }
    const { base: fullBase, request } = await lib.buildRequest(
      port,
      { repo: bare, base: base.slice(0, 8), head },
      { title: 'Poll', body: 'Polls the server.' },
      env,
    )
    assert.equal(fullBase, base)
    assert.deepEqual(request.changedFiles, ['a.js'])
    assert.deepEqual(request.commitMessages, ['feat: poll'])
    const scratch = fresh()
    const result = await runPanel(
      {
        processes: port,
        workspace: nodeWorkspace(port, env, scratch),
        env,
        programs: { find: async () => '/opt/bin/claude' } as ProgramFinder,
        claudeFile: '/opt/bin/claude',
        rng: { next: () => 0 },
      },
      request,
      { ...DEFAULT_PANEL_OPTIONS, trace: true },
    )
    const printed = lib.report({ base: fullBase, result, calls, seconds: 1 })
    assert.equal(printed['ok'], true, JSON.stringify(printed))
    assert.equal(printed['gate'], 'REVISE')
    const passes = printed.passes
    assert.deepEqual(passes.map((p) => p.lens).slice(0, 4), [
      'trace',
      'correctness',
      'intent',
      'security',
    ])
    assert.equal(passes[0]?.model, 'opus')
    assert.ok(passes.every((p) => p.readCalls >= 1))
    const findings = printed['findings'] as { lens: string; status: string; verdict: string }[]
    assert.equal(findings[0]?.lens, 'trace')
    assert.equal(findings[0]?.status, 'blocking')
    assert.equal(findings[0]?.verdict, 'confirmed')
    assert.ok(calls.length >= 6)
  })

  it('ends with a plain error, not a refusal, when git cannot read the repository or a commit', async () => {
    const failing: ProcessPort = {
      async run() {
        return { ...OK, exit: { code: 128, signal: null }, stderr: 'fatal: bad object\n' } as Ran
      },
    }
    await assert.rejects(
      lib.buildRequest(
        failing,
        { repo: '/nowhere', base: 'abcdef1', head: 'abcdef2' },
        { title: 'Poll', body: '' },
        {},
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.notEqual(error.constructor, lib.Refused)
        assert.match(error.message, /git rev-parse failed/)
        return true
      },
    )
  })
})
