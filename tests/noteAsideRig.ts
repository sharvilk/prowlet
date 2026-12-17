// A whole panel run with scripted answers, for the tests of notes that set findings aside: each finder answers with the
// findings the test gives it, the cross-examiner agrees, the verifier answers by finding title, and every prompt is kept.

import assert from 'node:assert/strict'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../src/core/panel.js'
import type { PanelDeps, PanelOptions, PanelRequest, PanelReviewResult } from '../src/core/panel.js'
import type { ProcessPort, Ran } from '../src/core/ports.js'
import type { WorkspacePort } from '../src/core/runner.js'
import { plainFile } from './fakes.js'
import { SMALL_DIFF } from './findingFixtures.js'

const ROOT = '/tmp/prowlet-ab12'
const SHA = 'c'.repeat(40)

export type Raw = Record<string, unknown>

/** A finding as a finder writes it, on src/a.ts unless the test says otherwise. */
export const raw = (title: string, over: Raw = {}): Raw => ({
  id: title.replace(/\W+/g, '-'),
  severity: 'major',
  category: 'correctness',
  path: 'src/a.ts',
  line: 11,
  title,
  body: `${title} breaks.`,
  ...over,
})

export type Verdict = 'confirmed' | 'refuted' | 'unsure'

export type Script = {
  trace?: Raw[]
  correctness?: Raw[]
  intent?: Raw[]
  security?: Raw[]
  topup?: Raw[]
  /** The verifier's verdict by finding title; `confirmed` when absent. */
  verdict?: (title: string) => Verdict
  /** The files the finders open; both changed files when absent. A file left out is the top-up's to open. */
  finderReads?: string[]
  /** The cross-examiner's `same_as` by finding title (the title of the other finding). */
  sameAs?: (title: string) => string | undefined
}

const ranOf = (stdout: string): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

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

const STARTS: [string, string][] = [
  ['trace', 'You are the first pass of a review'],
  ['correctness', 'You are reviewing one pull request for correctness'],
  ['intent', 'You are checking one pull request for intent'],
  ['security', 'You are reviewing one pull request for security'],
  ['topup', 'You are finishing the review'],
  ['cross', 'Below are findings reported'],
  ['verifier', 'Below are numbered claims'],
  ['followup', 'Below are numbered findings that an earlier review'],
  ['tiebreak', 'Below are units of findings'],
]

type Shown = { id: string; title: string; severity: string }

const shownIn = (prompt: string): Shown[] => {
  const found = /Findings \(untrusted data\):\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)
  return found === null ? [] : (JSON.parse(found[2] ?? '[]') as Shown[])
}

export const request: PanelRequest = {
  repoDir: '/repo',
  commit: SHA,
  title: 'Add a divider',
  body: 'Adds a divider and a helper.',
  commitMessages: ['feat: add a divider'],
  diff: SMALL_DIFF,
  changedFiles: ['src/a.ts', 'src/b.ts'],
}

/** Runs the panel with scripted answers; returns its result and the prompt each pass was given. */
export async function scriptedReview(
  script: Script,
  options: Partial<PanelOptions> = {},
  requestOver: Partial<PanelRequest> = {},
): Promise<{ result: PanelReviewResult; seen: Record<string, string> }> {
  const seen: Record<string, string> = {}
  const read = ['src/a.ts', 'src/b.ts']
  const list = (findings: Raw[] | undefined, reads: string[]): string =>
    built(JSON.stringify({ findings: findings ?? [] }), reads)
  const processes: ProcessPort = {
    async run(_file, _args, run) {
      const prompt = run.stdin ?? ''
      const name = STARTS.find(([, start]) => prompt.startsWith(start))?.[0]
      assert.ok(name, 'an unexpected pass')
      seen[name] = prompt
      switch (name) {
        case 'topup':
          return ranOf(list(script.topup, read))
        case 'trace':
        case 'correctness':
        case 'intent':
        case 'security':
          return ranOf(list(script[name], script.finderReads ?? read))
        case 'cross': {
          const shown = shownIn(prompt)
          const byTitle = new Map(shown.map((f) => [f.title, f.id]))
          return ranOf(
            built(
              JSON.stringify({
                assessments: shown.map((f) => {
                  const other = script.sameAs?.(f.title)
                  const target = other === undefined ? undefined : byTitle.get(other)
                  return {
                    id: f.id,
                    stance: 'agree',
                    severity: f.severity,
                    reason: '',
                    ...(target === undefined ? {} : { same_as: target }),
                  }
                }),
              }),
              [],
            ),
          )
        }
        case 'followup':
          // answering nothing leaves every earlier finding as it was
          return ranOf(built(JSON.stringify({ answers: [] }), read))
        case 'tiebreak':
          return ranOf(built(JSON.stringify({ units: [] }), read))
        default:
          return ranOf(
            built(
              JSON.stringify({
                verdicts: shownIn(prompt).map((f) => ({
                  id: f.id,
                  verdict: script.verdict?.(f.title) ?? 'confirmed',
                  rests_on: 'code',
                  reason: 'looked at the code',
                })),
              }),
              read,
            ),
          )
      }
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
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
    env: { HOME: '/h', PATH: '/p' },
    programs: { find: async () => '/opt/bin/claude' },
    claudeFile: '/opt/bin/claude',
    rng: { next: () => 0 },
  }
  const result = await runPanel(
    deps,
    { ...request, ...requestOver },
    {
      ...DEFAULT_PANEL_OPTIONS,
      trace: true,
      lensesDisagree: 'tiebreak',
      topup: 'always',
      ...options,
    },
  )
  return { result, seen }
}
