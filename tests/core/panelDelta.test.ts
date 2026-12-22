import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { EarlierFinding } from '../../src/core/earlierFindings.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelDeps, PanelRequest } from '../../src/core/panel.js'
import { inconsistencies } from '../../src/core/panelResult.js'
import {
  SINCE_LAST_NOTE,
  intentPrompt,
  reviewerPrompt,
  scrutinyPrompt,
  securityPrompt,
  tracePrompt,
} from '../../src/core/prompts.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { plainFile } from '../fakes.js'

const ROOT = '/tmp/prowlet-ab12'
const SHA = 'c'.repeat(40)

const ranOf = (stdout: string): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

/** A stream that reads the given files and answers with `result`. */
function built(result: string, reads: string[]): string {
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

const file = (path: string, line: string): string =>
  [
    `diff --git a/${path} b/${path}`,
    'index 111..222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    `+${line}`,
    '',
  ].join('\n')

const DIFF = file('src/a.ts', 'in a') + file('src/b.ts', 'in b') + file('package.json', 'in json')
const FILES = ['src/a.ts', 'src/b.ts', 'package.json']
const full: PanelRequest = {
  repoDir: '/repo',
  commit: SHA,
  title: 'Add things',
  body: 'Adds things.',
  commitMessages: ['feat: add things'],
  diff: DIFF,
  changedFiles: FILES,
}
const delta = (files: string[]): PanelRequest => ({
  ...full,
  delta: { files, diff: files.map((path) => file(path, `in ${path}`)).join('') },
})

function rig(replies: string[]) {
  const prompts: string[] = []
  const queue = [...replies]
  const processes: ProcessPort = {
    async run(_file, _args, options) {
      prompts.push(options.stdin ?? '')
      const next = queue.shift()
      if (next === undefined) throw new Error('unexpected run')
      return ranOf(next)
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
    },
    list: async () => FILES.map((path) => ({ path, kind: 'file' as const })),
    async kernelHits() {
      return []
    },
    async treePaths() {
      return FILES
    },
    fileFacts: plainFile,
    async apply() {},
    async dispose() {},
  }
  const deps: PanelDeps = {
    processes,
    workspace,
    env: { HOME: '/h', PATH: '/p' },
    programs: { find: async () => '/opt/bin/claude' },
    claudeFile: '/opt/bin/claude',
    rng: { next: () => 0 },
  }
  return { deps, prompts, left: () => queue.length }
}

const INTENT_OPENING = 'You are checking one pull request for intent'
const options = { ...DEFAULT_PANEL_OPTIONS, trace: false, lensesDisagree: 'hold' as const }
const none = built('{"findings":[]}', ['src/b.ts'])

const earlierFinding: EarlierFinding = {
  id: 'E1',
  key: 'src/a.ts|correctness|an earlier problem',
  severity: 'major',
  category: 'correctness',
  path: 'src/a.ts',
  title: 'An earlier problem',
  body: 'It breaks.',
  lens: 'correctness',
  claim: false,
  verified: true,
  kind: 'blocking',
  deletedBefore: false,
}

describe('runPanel: a follow-up that reads only what changed', () => {
  it('shows the lenses only the changed files and their diff, with the follow-up note', async () => {
    const { deps, prompts } = rig([none, none, none])
    const result = await runPanel(deps, delta(['src/b.ts']), options)
    assert.ok(result.ok)
    assert.equal(prompts.length, 3)
    const others = prompts.filter((prompt) => !prompt.includes(INTENT_OPENING))
    assert.equal(others.length, 2)
    for (const prompt of others) {
      assert.ok(prompt.includes(SINCE_LAST_NOTE))
      assert.ok(prompt.includes('[\n  "src/b.ts"\n]'))
      assert.ok(prompt.includes('diff --git a/src/b.ts'))
      assert.ok(!prompt.includes('diff --git a/src/a.ts'))
      assert.ok(!prompt.includes('diff --git a/package.json'))
    }
  })

  it('shows the intent lens the whole pull request, since the description covers all of it', async () => {
    const { deps, prompts } = rig([none, none, none])
    const result = await runPanel(deps, delta(['src/b.ts']), options)
    assert.ok(result.ok)
    const intent = prompts.filter((prompt) => prompt.includes(INTENT_OPENING))
    assert.equal(intent.length, 1)
    for (const path of FILES) {
      assert.ok(intent[0]?.includes(`diff --git a/${path}`))
      assert.ok(intent[0]?.includes(`"${path}"`))
    }
    assert.ok(!intent[0]?.includes(SINCE_LAST_NOTE))
  })

  it('marks the result delta, keeps the whole pull request in the coverage, and is never a PASS the policy may approve', async () => {
    const { deps } = rig([none, none, none])
    const result = await runPanel(deps, delta(['src/b.ts']), options)
    assert.ok(result.ok)
    assert.equal(result.panel.scope, 'delta')
    assert.deepEqual(result.panel.coverage.filesCovered, ['src/b.ts'])
    assert.equal(result.panel.coverage.required.length, 3)
    // a clean delta is a PASS to the panel, and the consistency check names it: the runner must not return it
    assert.equal(result.panel.gate, 'PASS')
    assert.deepEqual(inconsistencies(result.panel), [
      'PASS on a review that read only part of the pull request',
    ])
  })

  it('runs no scrutiny lens for a risky file outside the delta, and one for a risky file inside it', async () => {
    const outside = rig([none, none, none])
    await runPanel(outside.deps, delta(['src/b.ts']), options)
    assert.equal(outside.prompts.length, 3)
    const inside = rig([
      built('{"findings":[]}', ['src/b.ts', 'package.json']),
      none,
      none,
      built('{"findings":[]}', ['package.json']),
    ])
    const result = await runPanel(inside.deps, delta(['src/b.ts', 'package.json']), options)
    assert.ok(result.ok)
    assert.equal(inside.prompts.length, 4)
    assert.deepEqual(result.panel.riskFiles, [
      { path: 'package.json', kind: 'dependency_manifest' },
    ])
  })

  it('runs no top-up and no reading pass, however much of the pull request is unread', async () => {
    const { deps, prompts, left } = rig([none, none, none])
    const result = await runPanel(deps, delta(['src/b.ts']), {
      ...options,
      topup: 'always',
      approvalPossible: true,
    })
    assert.ok(result.ok)
    assert.equal(prompts.length, 3)
    assert.equal(left(), 0)
    assert.ok(
      !result.panel.passRecords.some((one) => one.pass === 'top-up' || one.pass === 'reading'),
    )
  })

  it('keeps an earlier finding open when the follow-up check cannot clear it, as a full review does', async () => {
    const { deps, left } = rig([
      none,
      none,
      none,
      built('{"answers":[{"id":"E1","answer":"still","cited":"x"}]}', ['src/a.ts']),
    ])
    const result = await runPanel(deps, delta(['src/b.ts']), {
      ...options,
      earlier: [earlierFinding],
    })
    assert.ok(result.ok)
    assert.equal(left(), 0, 'the follow-up check ran, over the whole pull request')
    assert.deepEqual(
      result.panel.earlier?.entries.map((one) => one.status),
      ['still'],
    )
    assert.equal(result.panel.scope, 'delta')
    assert.equal(result.panel.gate, 'REVISE')
    assert.equal(result.panel.blocking.length, 1)
  })

  it('a review of the whole pull request is told nothing about a follow-up and has no scope', async () => {
    const { deps, prompts } = rig([
      built('{"findings":[]}', FILES),
      none,
      none,
      built('{"findings":[]}', []),
    ])
    const result = await runPanel(deps, full, options)
    assert.ok(result.ok)
    assert.equal(result.panel.scope, undefined)
    for (const prompt of prompts) assert.ok(!prompt.includes('follow-up review'))
  })
})

describe('runPanel: nothing changed since the last review', () => {
  it('runs no pass, carries the earlier findings as blocking, and marks the result unchanged', async () => {
    const { deps, prompts } = rig([])
    const result = await runPanel(
      deps,
      { ...full, unchanged: true },
      {
        ...options,
        earlier: [earlierFinding],
      },
    )
    assert.ok(result.ok)
    assert.equal(prompts.length, 0)
    assert.equal(result.panel.scope, 'unchanged')
    assert.equal(result.panel.gate, 'REVISE')
    assert.equal(result.panel.passes, 0)
    assert.equal(result.panel.costUsd, 0)
    assert.equal(result.panel.blocking.length, 1)
    assert.deepEqual(result.panel.lenses[0], {
      lens: 'correctness',
      ran: false,
      why: 'nothing changed since the last review',
    })
    assert.deepEqual(
      result.panel.earlier?.entries.map((one) => one.status),
      ['still'],
    )
  })

  it('is still a STOP, with no scope, when the diff cannot be read', async () => {
    const { deps } = rig([])
    const result = await runPanel(deps, { ...full, unchanged: true, diffTruncated: true }, options)
    assert.ok(result.ok)
    assert.equal(result.panel.gate, 'STOP')
    assert.equal(result.panel.scope, undefined)
  })
})

describe('the lens prompts', () => {
  const shown = { title: 't', diff: 'd', paths: ['x'], body: 'b', commitMessages: ['m'] }
  const prompts = (sinceLast: boolean) => {
    const input = { ...shown, ...(sinceLast ? { sinceLast: true as const } : {}) }
    return [
      reviewerPrompt(input),
      intentPrompt(input),
      tracePrompt(input),
      securityPrompt(input),
      scrutinyPrompt(input, [{ path: 'x', kind: 'dependency_manifest' }]),
    ]
  }

  it('carry the follow-up note in each of the five finders when asked, and in none otherwise', () => {
    for (const prompt of prompts(true)) assert.ok(prompt.includes(SINCE_LAST_NOTE))
    for (const prompt of prompts(false)) assert.ok(!prompt.includes(SINCE_LAST_NOTE))
  })
})
