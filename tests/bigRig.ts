// Diffs of any size and a panel whose `claude` answers from the prompt, for the big-review tests.

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../src/core/panel.js'
import type { PanelDeps, PanelOptions, PanelRequest } from '../src/core/panel.js'
import type { ProcessPort, Ran, StartOptions } from '../src/core/ports.js'
import type { WorkspacePort } from '../src/core/runner.js'
import { plainFile } from './fakes.js'

export const ROOT = '/tmp/prowlet-big'
export const SHA = 'd'.repeat(40)

/** A new file of `lines` lines. */
export const added = (path: string, lines: number, text = 'x'): string =>
  [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines} @@`,
    ...Array.from({ length: lines }, (_, i) => `+${text}${i}`),
  ].join('\n')

export type Sized = [path: string, lines: number, text?: string]

/** A line long enough that 1,600 of them fill more than half of what one pass takes. */
export const WIDE = `${'x'.repeat(80)} `

export const diffOfFiles = (files: readonly Sized[]): string =>
  `${files.map(([path, lines, text]) => added(path, lines, text)).join('\n')}\n`

export type Call = { args: readonly string[]; prompt: string }
/** What one pass answers; `reads` defaults to every file the prompt lists. */
export type Answer = {
  text?: string
  reads?: string[]
  /** Grep and Glob calls made before the reads, with the input each was given. */
  searches?: { name: 'Grep' | 'Glob'; input: Record<string, unknown>; refused?: true }[]
  cost?: number
  over?: Partial<Ran>
  subtype?: string
}

export const passOf = (prompt: string): string => {
  const starts: [string, string][] = [
    ['You are planning the review', 'diagnosis'],
    ['You are reviewing the tests and documents', 'lighter'],
    ['You are glancing over', 'skimmed'],
    ['The groups of a large pull request', 'across'],
    ['You are reviewing one pull request for correctness', 'correctness'],
    ['You are checking one pull request for intent', 'intent'],
    ['You are reviewing one pull request for security', 'security'],
    ['Below are findings reported', 'cross'],
    [
      'You are finishing the review of one pull request. Earlier reviewers did not open the files below',
      'top-up',
    ],
    ['You are finishing the review', 'reading'],
  ]
  const known = starts.find(([start]) => prompt.startsWith(start))
  if (known !== undefined) return known[1]
  if (/"verdicts":\[/.test(prompt)) return 'verifier'
  if (/"findings":\[/.test(prompt) && /The files to open/.test(prompt)) return 'top-up'
  return 'trace'
}

export const listedFiles = (prompt: string): string[] => {
  const found = /The (?:changed files you can open|files to open)[^\n]*\n(`+)\n([\s\S]*?)\n\1/.exec(
    prompt,
  )
  if (found === null) return []
  const list = JSON.parse(found[2] ?? '[]') as (string | { path: string })[]
  return list.map((one) => (typeof one === 'string' ? one : one.path))
}

function stream(
  answer: Required<Pick<Answer, 'text' | 'reads' | 'searches' | 'cost'>>,
  subtype: string,
): string {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  const calls = [
    ...answer.searches,
    ...answer.reads.map((path) => ({ name: 'Read', input: { file_path: `${ROOT}/${path}` } })),
  ]
  calls.forEach((call, i) => {
    lines.push({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: `t${i}`, name: call.name, input: call.input }],
      },
    })
    lines.push({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: `t${i}`,
            is_error: 'refused' in call,
            content: 'x',
          },
        ],
      },
    })
  })
  lines.push({
    type: 'result',
    subtype,
    is_error: subtype !== 'success',
    result: answer.text,
    total_cost_usd: answer.cost,
  })
  return lines.map((line) => JSON.stringify(line)).join('\n')
}

export function bigPanel(
  files: readonly string[],
  reply: (pass: string, prompt: string, call: number) => Answer = () => ({}),
) {
  const calls: Call[] = []
  const processes: ProcessPort = {
    async run(_file, args, options: StartOptions) {
      const prompt = options.stdin ?? ''
      calls.push({ args, prompt })
      const pass = passOf(prompt)
      const answer = reply(pass, prompt, calls.length - 1)
      const fallback =
        pass === 'diagnosis'
          ? 'no plan'
          : pass === 'cross'
            ? '{"assessments":[]}'
            : pass === 'verifier'
              ? '{"verdicts":[]}'
              : '{"findings":[]}'
      return {
        exit: { code: 0, signal: null },
        stdout: stream(
          {
            text: answer.text ?? fallback,
            reads: answer.reads ?? listedFiles(prompt),
            searches: answer.searches ?? [],
            cost: answer.cost ?? 0.01,
          },
          answer.subtype ?? 'success',
        ),
        stderr: '',
        timedOut: false,
        aborted: false,
        killed: false,
        truncated: false,
        ...answer.over,
      }
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
    },
    async list() {
      return files.map((path) => ({ path, kind: 'file' as const }))
    },
    async treePaths() {
      return [...files]
    },
    async kernelHits() {
      return []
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
  return { deps, calls }
}

export const BIG_OPTIONS: PanelOptions = {
  ...DEFAULT_PANEL_OPTIONS,
  big: { minLines: 3000, minFiles: 100, budgetUsd: 30 },
  totalBudgetUsd: 5,
}

export const request = (diff: string, files: readonly string[]): PanelRequest => ({
  repoDir: '/clone',
  commit: SHA,
  title: 'a large change',
  body: 'description',
  commitMessages: ['one'],
  diff,
  changedFiles: files,
})

export async function review(
  files: readonly Sized[],
  options: PanelOptions = BIG_OPTIONS,
  reply?: (pass: string, prompt: string, call: number) => Answer,
) {
  const names = files.map(([path]) => path)
  const rig = bigPanel(names, reply)
  const result = await runPanel(rig.deps, request(diffOfFiles(files), names), options)
  return { ...rig, result }
}
