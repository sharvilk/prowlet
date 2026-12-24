// A whole review with the real checkout, the real lookup tool server and a stand-in claude that calls the tools
// it is allowed, the way claude does: it starts the server its `--mcp-config` names.

import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelOptions } from '../../src/core/panel.js'
import { LOOKUP_COMMAND } from '../../src/core/lookups.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { nodeProgramFinder } from '../../src/ports/program.js'
import { nodeWorkspace } from '../../src/ports/workspace.js'
import { git, scratch } from '../hostileFixture.js'
import { ENTRY, factsFor } from '../lookupRig.js'

let dir = ''
before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const STUB = (record: string): string => `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (input += d)).on('end', async () => {
  const args = process.argv.slice(2)
  const after = (flag) => (args.indexOf(flag) < 0 ? undefined : args[args.indexOf(flag) + 1])
  const config = JSON.parse(after('--mcp-config')).mcpServers.prowlet
  const allowed = (after('--allowedTools') ?? '').split(',').filter(Boolean)
  const lines = []
  const use = (id, name, inputOf, content) => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: inputOf }] } })
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content }] } })
  }
  let answers = ''
  if (config !== undefined) {
    const calls = allowed.map((name, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: name.split('__')[2], arguments: name.endsWith('git_log') ? { path: 'app.txt' } : name.endsWith('git_blame') ? { path: 'app.txt', start: 1, end: 1 } : {} } }))
    // as claude does: the server's input stays open until every call has its answer
    const server = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'] })
    server.stdout.setEncoding('utf8').on('data', (d) => {
      answers += d
      if (answers.split('\\n').length > calls.length) server.stdin.end()
    })
    const timer = setTimeout(() => server.kill('SIGKILL'), 30000)
    server.stdin.write(calls.map((c) => JSON.stringify(c)).join('\\n') + '\\n')
    await new Promise((done) => server.once('close', done))
    clearTimeout(timer)
    allowed.forEach((name, i) => use('l' + i, name, {}, 'x'))
  }
  use('r', 'Read', { file_path: process.cwd() + '/app.txt' }, 'x')
  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ input, args, answers }) + '\\n')
  const ids = [...new Set(input.match(/\\bF\\d+\\b/g) ?? [])]
  let result = { findings: [{ id: 'x1', path: 'app.txt', line: 2, severity: 'major', category: 'correctness', title: 'Added line breaks the reader', body: 'The new line is read as data.', evidence: 'added by the pull request' }] }
  if (input.includes('"assessments"')) result = { assessments: ids.map((id) => ({ id, stance: 'agree', severity: 'major', reason: 'yes' })) }
  else if (input.includes('"verdicts"')) result = { verdicts: ids.map((id) => ({ id, verdict: 'confirmed', reason: 'app.txt holds it' })) }
  lines.push({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(result), total_cost_usd: 0.01 })
  process.stdout.write(lines.map((l) => JSON.stringify(l)).join('\\n'))
})
`

type Seen = { input: string; args: string[]; answers: string }

async function review(name: string, options: Partial<PanelOptions>) {
  const root = join(dir, name)
  const repo = join(root, 'origin')
  await mkdir(repo, { recursive: true })
  await git(repo, 'init', '--quiet', '--initial-branch=main')
  await git(repo, 'config', 'user.email', 'a@example.com')
  await git(repo, 'config', 'user.name', 'a')
  await writeFile(join(repo, 'app.txt'), 'one\n')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '--quiet', '-m', 'base')
  await writeFile(join(repo, 'app.txt'), 'one\nadded by the pull request\n')
  await git(repo, 'commit', '--quiet', '-am', 'change')
  const commit = await git(repo, 'rev-parse', 'HEAD')
  const diff = await git(repo, 'diff', 'HEAD~1', 'HEAD')
  const base = await git(repo, 'rev-parse', 'HEAD~1')
  const record = join(root, 'seen.jsonl')
  const claude = join(root, 'claude')
  await writeFile(claude, STUB(record))
  await chmod(claude, 0o755)
  const env = { HOME: root, PATH: process.env.PATH }
  let asked = 0
  const result = await runPanel(
    {
      processes: nodeProcesses,
      workspace: nodeWorkspace(nodeProcesses, env, root),
      programs: nodeProgramFinder,
      env,
      claudeFile: claude,
      lookupProgram: { file: process.execPath, args: [ENTRY, LOOKUP_COMMAND] },
      rng: { next: () => 0 },
    },
    {
      repoDir: join(repo, '.git'),
      commit,
      title: 'Add a line',
      body: 'Adds a line.',
      commitMessages: ['change'],
      diff: `${diff}\n`,
      changedFiles: ['app.txt'],
      lookupFacts: () => {
        asked++
        const entry = { who: 'bob', author: false, at: 0, path: null, line: null }
        return Promise.resolve(
          factsFor(commit, {
            base,
            comments: { ok: true, complete: true, entries: [{ ...entry, text: 'SEEN-BY-BOB' }] },
          }),
        )
      },
    },
    { ...DEFAULT_PANEL_OPTIONS, ...options },
  )
  const seen = (await readFile(record, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Seen)
  return { result, seen, asked }
}

const allowedOf = (one: Seen): string => one.args[one.args.indexOf('--allowedTools') + 1] ?? ''

describe('a review with lookups on', () => {
  it('gives each pass its tools, answers them, and counts the calls', async () => {
    const { result, seen, asked } = await review('on', { lookups: true })
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(asked, 1)
    const finders = seen.filter((one) => one.args.includes('--allowedTools'))
    const refuter = finders.filter((one) => !allowedOf(one).includes('pr_comments'))
    const others = seen.filter((one) => !one.args.includes('--allowedTools'))
    assert.equal(finders.length - refuter.length >= 4, true)
    assert.equal(refuter.length, 1)
    assert.ok(others.length >= 1, 'the cross-examination has no tools')
    for (const one of finders) assert.match(one.input, /You can also look things up/)
    for (const one of finders.filter((f) => !refuter.includes(f))) {
      assert.match(one.answers, /SEEN-BY-BOB/)
      assert.match(one.answers, /\[in this pull request: the author's claim\] \S+ a: change/)
    }
    // the refuter: the pull request's commit bare, the base's in full
    assert.match(refuter[0]?.answers ?? '', /a commit of this pull request/)
    assert.doesNotMatch(refuter[0]?.answers ?? '', /a: change|: change/)
    assert.match(refuter[0]?.answers ?? '', /a: base/)
    assert.doesNotMatch(refuter[0]?.answers ?? '', /SEEN-BY-BOB/)
    assert.doesNotMatch(refuter[0]?.input ?? '', /pr_comments|ci_log/)
    for (const one of others) assert.doesNotMatch(one.input, /look things up/)
    const counts = result.panel.passRecords.map((r) => r.lookups ?? 0)
    assert.equal(
      counts.reduce((a, b) => a + b, 0),
      (finders.length - 1) * 4 + 2,
    )
    assert.equal(result.panel.forbiddenRefused, 0)
    assert.equal(result.passUsage?.filter((p) => p.lookups === 4).length, finders.length - 1)
  })

  it('off, reads nothing and starts every pass as before', async () => {
    const off = await review('off', {})
    assert.ok(off.result.ok)
    assert.equal(off.asked, 0)
    for (const one of off.seen) {
      assert.equal(one.args[one.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}')
      assert.equal(one.args.includes('--allowedTools'), false)
      assert.doesNotMatch(one.input, /look things up|mcp__/)
    }
    assert.equal(
      off.result.panel.passRecords.some((r) => 'lookups' in r),
      false,
    )
  })
})
