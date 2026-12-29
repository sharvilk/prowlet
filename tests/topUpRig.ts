// A scripted engine for the top-up: the lenses open what they are told to (nothing by default), and each top-up pass
// is answered by a model given the files the pass was asked to open.

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../src/core/panel.js'
import type { PanelDeps, PanelOptions, PanelRequest } from '../src/core/panel.js'
import type { PanelResult } from '../src/core/panelResult.js'
import type { ProcessPort, Ran } from '../src/core/ports.js'
import type { WorkspacePort } from '../src/core/runner.js'
import { plainFile } from './fakes.js'
import { ROOT, SHA, stream } from './tripwireFixtures.js'

export type ScriptedRead = { path: string; offset?: number; limit?: number }
export type Asked = { path: string; unreadHunks?: string[] }
export type Turn = {
  reads?: ScriptedRead[]
  findings?: unknown[]
  cost?: number
  /** How the pass goes wrong, after making its reads. */
  fail?: 'timeout' | 'garbage' | 'budget' | 'usage' | 'abort' | 'breach' | 'refused'
}
export type Model = (asked: Asked[], call: number) => Turn

export const TOPUP_MARK = 'Your only job is to open them with the Read tool'

export const nameOf = (i: number): string => `src/f${String(i).padStart(2, '0')}.ts`
export const namesOf = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => nameOf(i + 1))

/** Each file with `hunks` hunks of three added lines, at lines 1-3, 101-103 and so on. */
export function diffOf(paths: readonly string[], hunks = 1, lines = 3): string {
  return paths
    .map((path) =>
      [
        `diff --git a/${path} b/${path}`,
        'index 111..222 100644',
        `--- a/${path}`,
        `+++ b/${path}`,
        ...Array.from({ length: hunks }, (_, h) => [
          `@@ -${h * 100 + 1},0 +${h * 100 + 1},${lines} @@`,
          ...Array.from({ length: lines }, (_, l) => `+line ${l}`),
        ]).flat(),
      ].join('\n'),
    )
    .join('\n')
    .concat('\n')
}

export function requestFor(paths: readonly string[], diff = diffOf(paths)): PanelRequest {
  return {
    repoDir: '/repo',
    commit: SHA,
    title: 'Add lines',
    body: 'Adds lines.',
    commitMessages: ['feat: add lines'],
    diff,
    changedFiles: [...paths],
  }
}

export function answer(turn: Turn): Ran {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  const reads = turn.reads ?? []
  reads.forEach((read, i) => {
    lines.push({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: `t${i}`,
            name: 'Read',
            input: {
              file_path: `${ROOT}/${read.path}`,
              ...(read.offset === undefined ? {} : { offset: read.offset }),
              ...(read.limit === undefined ? {} : { limit: read.limit }),
            },
          },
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
  if (turn.fail === 'breach' || turn.fail === 'refused') {
    lines.push({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'bad', name: 'Bash', input: {} }] },
    })
    lines.push({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'bad',
            is_error: turn.fail === 'refused',
            content: 'x',
          },
        ],
      },
    })
  }
  const budget = turn.fail === 'budget'
  lines.push({
    type: 'result',
    subtype: budget ? 'error_max_budget_usd' : 'success',
    is_error: budget,
    result:
      turn.fail === 'garbage' ? 'not json' : JSON.stringify({ findings: turn.findings ?? [] }),
    total_cost_usd: turn.cost ?? 0.1,
  })
  const stdout =
    turn.fail === 'usage'
      ? stream('usage-limit')
      : lines.map((line) => JSON.stringify(line)).join('\n')
  return {
    exit: { code: 0, signal: null },
    stdout,
    stderr: '',
    timedOut: turn.fail === 'timeout',
    aborted: turn.fail === 'abort',
    killed: false,
    truncated: false,
  }
}

/** What a pass of each kind costs; one given less than that stops at its cap, having spent it. */
export type Prices = {
  lens: number
  list: number
  cross: number
  verifier: number
  followup?: number
}

/** Agrees with every finding shown, or confirms it: whichever of the two the pass was asked for. */
function judged(prompt: string, cost = 0.1): Ran {
  const block = /Findings \(untrusted data\):\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)?.[2] ?? '[]'
  const shown = JSON.parse(block) as { id: string; severity: string }[]
  const cross = prompt.includes('"assessments"')
  const body = cross
    ? {
        assessments: shown.map(({ id, severity }) => ({
          id,
          stance: 'agree',
          severity,
          reason: '',
        })),
      }
    : {
        verdicts: shown.map(({ id }) => ({
          id,
          rests_on: 'code',
          verdict: 'confirmed',
          reason: 'it is real',
        })),
      }
  return resulting(JSON.stringify(body), cost)
}

function resulting(result: string, cost: number): Ran {
  const stdout = [
    { type: 'system', subtype: 'init' },
    { type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: cost },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')
  return {
    exit: { code: 0, signal: null },
    stdout,
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  }
}

export type Rig = {
  /** Reads each lens makes. */
  lensReads?: ScriptedRead[]
  lensFindings?: unknown[]
  reading?: (paths: string[], call: number) => Turn
  /** What each run of the trace answers, the second reading included; as a lens where not given. */
  trace?: (call: number) => Turn
  options?: Partial<PanelOptions>
  request?: PanelRequest
  prices?: Prices
}

export type Seen = {
  /** What each top-up pass was asked to open. */
  asked: Asked[][]
  reading: string[][]
  /** How many times the trace ran. */
  traced: number
  /** The money each top-up pass was given. */
  budgets: number[]
  /** The money the follow-up check was given, each time it ran. */
  followups: number[]
  timeouts: number[]
}

const listIn = (prompt: string): unknown =>
  JSON.parse(/The files to open[^\n]*\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)?.[2] ?? '[]')

export async function review(paths: readonly string[], model: Model, rig: Rig = {}) {
  const request = rig.request ?? requestFor(paths)
  const seen: Seen = {
    asked: [],
    reading: [],
    traced: 0,
    budgets: [],
    followups: [],
    timeouts: [],
  }
  const processes: ProcessPort = {
    async run(_file, args, options) {
      const prompt = options.stdin ?? ''
      const cap = args.indexOf('--max-budget-usd')
      /** Null where the pass fits its cap, or has none; else how it ends. */
      const tooDear = (price: number | undefined): Ran | null =>
        price !== undefined && cap >= 0 && Number(args[cap + 1]) < price
          ? answer({ cost: Number(args[cap + 1]), fail: 'budget' })
          : null
      if (prompt.includes(TOPUP_MARK)) {
        const asked = listIn(prompt) as Asked[]
        seen.asked.push(asked)
        const at = args.indexOf('--max-budget-usd')
        if (at >= 0) seen.budgets.push(Number(args[at + 1]))
        seen.timeouts.push(options.timeoutMs ?? 0)
        const turn = model(asked, seen.asked.length - 1)
        const price = rig.prices?.list
        return tooDear(price) ?? answer(price === undefined ? turn : { ...turn, cost: price })
      }
      if (prompt.includes('open each of them, whole')) {
        const listed = listIn(prompt) as string[]
        seen.reading.push(listed)
        return answer(rig.reading?.(listed, seen.reading.length - 1) ?? {})
      }
      if (prompt.startsWith('Below are numbered findings that an earlier review')) {
        if (cap >= 0) seen.followups.push(Number(args[cap + 1]))
        const price = rig.prices?.followup
        // answering nothing leaves every earlier finding as it was
        return tooDear(price) ?? resulting(JSON.stringify({ answers: [] }), price ?? 0.1)
      }
      if (prompt.includes('Findings (untrusted data):')) {
        const price = prompt.includes('"assessments"') ? rig.prices?.cross : rig.prices?.verifier
        return tooDear(price) ?? judged(prompt, price)
      }
      if (rig.trace !== undefined && prompt.startsWith('You are the first pass of a review')) {
        return answer(rig.trace(seen.traced++))
      }
      const price = rig.prices?.lens
      const dear = tooDear(price)
      if (dear !== null) return dear
      return answer({
        ...(price === undefined ? {} : { cost: price }),
        ...(rig.lensReads === undefined ? {} : { reads: rig.lensReads }),
        ...(rig.lensFindings === undefined ? {} : { findings: rig.lensFindings }),
      })
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
    },
    list: async () => request.changedFiles.map((path) => ({ path, kind: 'file' as const })),
    treePaths: async () => [...request.changedFiles],
    async kernelHits() {
      return []
    },
    async readText() {
      return 'plain words\n'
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
  const result = await runPanel(deps, request, {
    ...DEFAULT_PANEL_OPTIONS,
    trace: false,
    lensesDisagree: 'hold',
    ...rig.options,
  })
  return { result, seen }
}

export function panelOf(result: Awaited<ReturnType<typeof review>>['result']): PanelResult {
  if (!result.ok) throw new Error(`the review failed: ${result.failure.kind}`)
  return result.panel
}

export const opening =
  (count: number): Model =>
  (asked) => ({ reads: asked.slice(0, count).map(({ path }) => ({ path })) })
export const openingAll: Model = (asked) => ({ reads: asked.map(({ path }) => ({ path })) })
