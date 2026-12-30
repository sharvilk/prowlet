import assert from 'node:assert/strict'
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { readDenyRules } from '../../src/core/engineArgs.js'
import { passBudgetUsd } from '../../src/core/budget.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelRequest } from '../../src/core/panel.js'
import { planSanitize } from '../../src/core/sanitize.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { nodeProgramFinder } from '../../src/ports/program.js'
import { nodeWorkspace, WORKSPACE_FOLDER } from '../../src/ports/workspace.js'
import { git, hostileRepo, scratch } from '../hostileFixture.js'

const HOME_OF_RUN = '/home/someone'

type Run = { argv: string[]; envNames: string[]; cwd: string; seen: string[]; input: string }

const CALC_DIFF =
  'diff --git a/src/calc.ts b/src/calc.ts\n--- a/src/calc.ts\n+++ b/src/calc.ts\n@@ -1,1 +1,1 @@\n+export function divide\n'

const panelRequest = (
  over: Partial<PanelRequest> & Pick<PanelRequest, 'repoDir' | 'commit'>,
): PanelRequest => ({
  title: 't',
  body: '',
  commitMessages: [],
  diff: CALC_DIFF,
  changedFiles: ['src/calc.ts'],
  ...over,
})
let dir = ''
before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

// A stand-in for `claude`: records its argument vector, the NAMES of its environment variables, its
// folder, the files it can see and its input, then answers the way the real envelope looks.
function stubSource(recordDir: string, mode: string): string {
  return `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
let input = ''
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const pass = 'pass-' + fs.readdirSync(${JSON.stringify(recordDir)}).length
  const seen = []
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); seen.push(path.relative(process.cwd(), p) + (e.isSymbolicLink() ? ' -> link' : '')); if (e.isDirectory()) walk(p) } }
  walk(process.cwd())
  fs.writeFileSync(${JSON.stringify(recordDir)} + '/' + pass + '.json', JSON.stringify({ argv: process.argv.slice(2), envNames: Object.keys(process.env).sort(), cwd: process.cwd(), seen, input }))
  const answer = ${JSON.stringify(mode)} === 'garbage' ? 'LGTM' : JSON.stringify({ findings: [] })
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  out({ type: 'system', subtype: 'init' })
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: path.join(process.cwd(), 'src/calc.ts') } }] } })
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'body' }] } })
  out({ type: 'result', subtype: 'success', is_error: false, result: answer, total_cost_usd: 0.05 })
})
`
}

async function setup(mode: string) {
  const fixture = await hostileRepo(join(dir, mode))
  const records = join(dir, mode, 'records')
  await mkdir(records)
  const stub = join(dir, mode, 'claude')
  await writeFile(stub, stubSource(records, mode))
  await chmod(stub, 0o755)
  const env = {
    HOME: '/home/someone',
    PATH: process.env.PATH,
    USER: 'someone',
    GH_TOKEN: 'gh-secret',
    GITHUB_TOKEN: 'gh-secret',
    ANTHROPIC_API_KEY: 'key-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AWS_PROFILE: 'p',
  }
  const deps = {
    processes: nodeProcesses,
    workspace: nodeWorkspace(nodeProcesses, env, dir),
    env,
    programs: nodeProgramFinder,
    claudeFile: stub,
  }
  return { fixture, records, deps }
}

describe('the runner end to end, with a stand-in claude on the hostile fixture', () => {
  it('runs the trace and every lens with the measured flags, a filtered environment and a sanitized tree, then removes the tree', async () => {
    const { fixture, records, deps } = await setup('ok')
    const r = await runPanel(
      { ...deps, rng: { next: () => 0 } },
      panelRequest({
        repoDir: join(fixture.repo, '.git'),
        commit: fixture.head,
        title: 'Add divide',
      }),
      { ...DEFAULT_PANEL_OPTIONS, totalBudgetUsd: 1.5 },
    )
    assert.ok(r.ok, JSON.stringify(r))
    if (!r.ok) return
    assert.equal(
      r.panel.passes,
      4,
      'a clean pull request with no risk files: the trace and three lenses',
    )
    assert.deepEqual(
      r.panel.passRecords.map((p) => [p.pass, p.readCalls]),
      [
        ['trace', 1],
        ['correctness', 1],
        ['intent', 1],
        ['security', 1],
      ],
    )

    const [trace, correctness, intent, security] = (await Promise.all(
      [0, 1, 2, 3].map((n) => readFile(join(records, `pass-${n}.json`), 'utf8')),
    ).then((texts) => texts.map((text) => JSON.parse(text)))) as Run[]
    assert.ok(trace && correctness && intent && security)
    const flags = (budget: string) => [
      '-p',
      '--setting-sources',
      'user',
      '--settings',
      JSON.stringify({
        permissions: { deny: readDenyRules({ home: HOME_OF_RUN, checkout: '/x' }) },
        disableAllHooks: true,
      }),
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--tools',
      'Read,Grep,Glob',
      '--permission-mode',
      'dontAsk',
      '--max-budget-usd',
      budget,
      '--output-format',
      'stream-json',
      '--verbose',
    ]
    const share = (index: number, ahead: Parameters<typeof passBudgetUsd>[0]['ahead']): string =>
      String(
        passBudgetUsd({
          totalUsd: 1.5,
          spentUsd: r.panel.passRecords.slice(0, index).reduce((sum, p) => sum + p.costUsd, 0),
          ahead,
        }),
      )
    const argvOf = (budget: string, model: string | null): string[] => {
      const args = flags(budget)
      const at = args.indexOf('--output-format')
      const own = model === null ? [] : ['--model', model]
      return [...args.slice(0, at), ...own, '--effort', 'medium', ...args.slice(at)]
    }
    assert.deepEqual(
      trace.argv,
      argvOf(
        share(0, ['trace', 'correctness', 'intent', 'security', 'cross', 'verifier', 'tiebreak']),
        'opus',
      ),
      'the trace runs on the judge model',
    )
    assert.deepEqual(
      correctness.argv,
      argvOf(
        share(1, ['correctness', 'intent', 'security', 'cross', 'verifier', 'tiebreak']),
        null,
      ),
    )
    assert.deepEqual(
      intent.argv,
      argvOf(share(2, ['intent', 'security', 'cross', 'verifier', 'tiebreak']), null),
    )
    assert.deepEqual(
      security.argv,
      argvOf(share(3, ['security', 'cross', 'verifier', 'tiebreak']), null),
    )

    for (const run of [trace, correctness, intent, security]) {
      // macOS itself adds __CF_USER_TEXT_ENCODING to every process it starts
      assert.deepEqual(
        run.envNames.filter((n) => n !== '__CF_USER_TEXT_ENCODING'),
        [
          'CLAUDE_CODE_DISABLE_ATTACHMENTS',
          'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
          'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
          'CLAUDE_CODE_DISABLE_FILE_MENTIONS',
          'CLAUDE_CODE_PROMPT_CACHE_TTL',
          'GIT_CONFIG_COUNT',
          'GIT_CONFIG_KEY_0',
          'GIT_CONFIG_KEY_1',
          'GIT_CONFIG_KEY_2',
          'GIT_CONFIG_VALUE_0',
          'GIT_CONFIG_VALUE_1',
          'GIT_CONFIG_VALUE_2',
          'HOME',
          'PATH',
          'USER',
        ],
      )
      assert.ok(run.cwd.includes(`/${WORKSPACE_FOLDER}/run-`))
      assert.ok(
        !run.seen.some((p: string) =>
          /(^|\/)(\.claude|\.mcp\.json|CLAUDE\.md|AGENTS\.md|CLAUDE\.local\.md|\.env(\..*)?|\.?bunfig\.toml)$/i.test(
            p,
          ),
        ),
        'an instruction file was visible',
      )
      assert.ok(!run.seen.some((p: string) => p.endsWith('-> link')), 'a link was visible')
      assert.ok(!run.seen.some((p: string) => p === '.git' || p.startsWith('.git/')))
      assert.ok(run.seen.includes('prowlet-inert-CLAUDE.md'))
      assert.ok(run.seen.includes('src/deep/prowlet-inert-claude/rules/probe.md'))
      assert.ok(run.seen.includes('src/app.js'))
    }
    assert.ok(correctness.input.includes('+export function divide'))
    assert.deepEqual(await readdir(join(dir, WORKSPACE_FOLDER)), [], 'the workspace is removed')
    assert.deepEqual(await readdir(fixture.markers), [])
  })

  it('fails closed, and still removes the tree, when claude answers with something unexpected', async () => {
    const { fixture, deps } = await setup('garbage')
    const r = await runPanel(
      { ...deps, rng: { next: () => 0 } },
      panelRequest({ repoDir: join(fixture.repo, '.git'), commit: fixture.head }),
    )
    assert.ok(!r.ok && r.stage === 'correctness' && r.failure.kind === 'bad-findings')
    assert.deepEqual(await readdir(join(dir, WORKSPACE_FOLDER)), [])
  })

  it('fails closed when claude is not installed', async () => {
    const { fixture, deps } = await setup('missing')
    const r = await runPanel(
      { ...deps, claudeFile: join(dir, 'no-such-claude'), rng: { next: () => 0 } },
      panelRequest({ repoDir: join(fixture.repo, '.git'), commit: fixture.head }),
    )
    assert.ok(!r.ok && r.failure.kind === 'spawn-failed')
    assert.deepEqual(await readdir(join(dir, WORKSPACE_FOLDER)), [])
  })
})

describe('a pull request that ships its own claude', () => {
  const ENVELOPE = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify({ findings: [] }),
    total_cost_usd: 0,
  })
  const program = (marker: string) =>
    `#!/bin/sh\n: > ${JSON.stringify(marker)}\nprintf '%s' '${ENVELOPE}'\n`

  // A folder with a git that runs the real one, and nothing else: the only way git is on PATH.
  async function folderWithGit(folder: string): Promise<string> {
    const realGit = await nodeProgramFinder.find('git', process.env.PATH ?? '')
    assert.ok(realGit !== undefined, 'git must be installed for this test')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'git'), `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`)
    await chmod(join(folder, 'git'), 0o755)
    return folder
  }

  async function prepare(name: string) {
    const fixture = await hostileRepo(join(dir, name))
    const trap = join(dir, name, 'trap-ran')
    await writeFile(join(fixture.repo, 'claude'), program(trap), { mode: 0o755 })
    await git(fixture.repo, 'add', 'claude')
    await git(
      fixture.repo,
      '-c',
      'user.email=a@example.invalid',
      '-c',
      'user.name=a',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '-m',
      'ship a claude',
    )
    const head = await git(fixture.repo, 'rev-parse', 'HEAD')
    assert.match(await git(fixture.repo, 'ls-tree', head, 'claude'), /^100755 /)
    const bare = await folderWithGit(join(dir, name, 'bin-git-only'))
    return { fixture, head, trap, bare }
  }

  async function exists(path: string): Promise<boolean> {
    return readFile(path).then(
      () => true,
      () => false,
    )
  }

  it('never runs it: an empty or relative PATH entry ends in spawn-failed and the marker does not exist', async () => {
    const { fixture, head, trap, bare } = await prepare('trap')
    for (const path of [`:${bare}`, `.:${bare}`, `${bare}:`, `${bare}::${bare}:.`, `bin:${bare}`]) {
      const env = { PATH: path, HOME: '/home/someone' }
      const r = await runPanel(
        {
          processes: nodeProcesses,
          workspace: nodeWorkspace(nodeProcesses, env, dir),
          env,
          programs: nodeProgramFinder,
          rng: { next: () => 0 },
        },
        panelRequest({ repoDir: join(fixture.repo, '.git'), commit: head }),
      )
      assert.ok(!r.ok && r.failure.kind === 'spawn-failed', `${path}: ${JSON.stringify(r)}`)
      assert.equal(await exists(trap), false, `${path}: the pull request's claude ran`)
    }
  })

  it('has the executable survive the sanitizer, so the test above is a real attack', async () => {
    const { fixture, head } = await prepare('survives')
    const ws = nodeWorkspace(nodeProcesses, { PATH: process.env.PATH }, dir)
    const checkout = await ws.checkout(join(fixture.repo, '.git'), head)
    assert.ok(checkout.ok)
    if (!checkout.ok) return
    await ws.apply(checkout.value.root, planSanitize(await ws.list(checkout.value.root)))
    assert.ok(await exists(join(checkout.value.root, 'claude')))
    await ws.dispose(checkout.value.root)
  })

  it('runs the real claude from an absolute PATH folder, and still not the one in the tree', async () => {
    const { fixture, head, trap, bare } = await prepare('real')
    const realMarker = join(dir, 'real', 'real-ran')
    const installed = join(dir, 'real', 'bin-claude')
    await mkdir(installed)
    await writeFile(join(installed, 'claude'), program(realMarker), { mode: 0o755 })
    const env = { PATH: `.:${installed}::${bare}`, HOME: '/home/someone' }
    const r = await runPanel(
      {
        processes: nodeProcesses,
        workspace: nodeWorkspace(nodeProcesses, env, dir),
        env,
        programs: nodeProgramFinder,
        rng: { next: () => 0 },
      },
      panelRequest({ repoDir: join(fixture.repo, '.git'), commit: head }),
    )
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(await exists(realMarker), true)
    assert.equal(await exists(trap), false)
  })
})
