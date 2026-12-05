// Scripted passes for the tripwire and deny-rule tests: a panel whose `claude` is a queue of canned
// streams, in a fake checkout, with the arguments of every call kept.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { PanelDeps, PanelRequest } from '../src/core/panel.js'
import type { ProcessPort, Ran, StartOptions } from '../src/core/ports.js'
import type { WorkspacePort } from '../src/core/runner.js'
import { plainFile } from './fakes.js'
import { SMALL_DIFF } from './findingFixtures.js'

export const ROOT = '/tmp/prowlet-ab12'
export const SHA = 'c'.repeat(40)
export const STATE = '/Users/x/.prowlet'

export const stream = (name: string): string =>
  readFileSync(join(process.cwd(), 'tests/fixtures/stream', `stream-${name}.ndjson`), 'utf8')

export type Step = { tool: string; input: Record<string, unknown>; ok: boolean }

/** A stream that makes the given tool calls (each answered ok or refused), then answers with `result`. */
export function streamOf(steps: Step[], result = '{"findings":[]}'): string {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  steps.forEach((step, i) => {
    lines.push({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: `t${i}`, name: step.tool, input: step.input }],
      },
    })
    lines.push({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: `t${i}`, is_error: !step.ok, content: 'text' },
        ],
      },
    })
  })
  lines.push({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.1 })
  return lines.map((line) => JSON.stringify(line)).join('\n')
}

export const readOf = (path: string, ok = true): Step => ({
  tool: 'Read',
  input: { file_path: path },
  ok,
})

/** The two ordinary lens answers, then (when the first has a finding) a cross-examination and a verifier. */
export const normal = stream('normal')
export const major = stream('panel-finding-major')
export const agree = stream('panel-cross-agree')

export const request: PanelRequest = {
  repoDir: '/repo',
  commit: SHA,
  title: 'Add a divider',
  body: 'Adds a divider and a helper.',
  commitMessages: ['feat: add a divider'],
  diff: SMALL_DIFF,
  changedFiles: ['src/a.ts', 'src/b.ts'],
}

export type Calls = { args: readonly string[]; options: StartOptions }[]

/** What a scripted `claude` prints, or prints and then ends with (a time limit, a cut stream, a failed exit). */
export type Reply = string | { stdout: string; over: Partial<Ran> }

export function scriptedPanel(
  replies: Reply[],
  extra: Partial<PanelDeps> = {},
  checkout: { root: string; realRoot?: string } = { root: ROOT },
) {
  const calls: Calls = []
  const queue = [...replies]
  const processes: ProcessPort = {
    async run(_file, args, options) {
      calls.push({ args, options })
      const next = queue.shift()
      if (next === undefined) throw new Error('unexpected run')
      return {
        exit: { code: 0, signal: null },
        stdout: typeof next === 'string' ? next : next.stdout,
        stderr: '',
        timedOut: false,
        aborted: false,
        killed: false,
        truncated: false,
        ...(typeof next === 'string' ? {} : next.over),
      } satisfies Ran
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: checkout }
    },
    async list() {
      return request.changedFiles.map((path) => ({ path, kind: 'file' as const }))
    },
    async kernelHits() {
      return []
    },
    async treePaths() {
      return [...request.changedFiles]
    },
    fileFacts: plainFile,
    async apply() {},
    async dispose() {},
  }
  const deps: PanelDeps = {
    processes,
    workspace,
    env: { HOME: '/Users/x', PATH: '/p' },
    programs: { find: async () => '/opt/bin/claude' },
    claudeFile: '/opt/bin/claude',
    rng: { next: () => 0 },
    ...extra,
  }
  return { deps, calls, left: () => queue.length }
}
