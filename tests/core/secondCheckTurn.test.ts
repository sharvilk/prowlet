// The whole way: the panel runs with a scripted `claude`, the publish step says whether a request would be made,
// and the result is published over a scripted GitHub.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SECOND_CHECK_REFUSED_SENTENCE } from '../../src/core/changeRequest.js'
import { KEPT_PASSES } from '../../src/core/keptPasses.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelDeps, PanelRequest } from '../../src/core/panel.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { wouldRequest } from '../../src/core/publishStep.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { plainFile } from '../fakes.js'
import { SMALL_DIFF } from '../findingFixtures.js'
import { HEAD, build } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const ROOT = '/tmp/prowlet-ab12'
const FILES = ['src/a.ts', 'src/b.ts']

function built(result: string): Ran {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  FILES.forEach((path, i) => {
    const use = { type: 'tool_use', id: `t${i}`, name: 'Read', input: {} }
    use.input = { file_path: `${ROOT}/${path}` }
    lines.push({ type: 'assistant', message: { content: [use] } })
    lines.push({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: false, content: 'x' }],
      },
    })
  })
  lines.push({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.1 })
  return {
    exit: { code: 0, signal: null },
    stdout: lines.map((line) => JSON.stringify(line)).join('\n'),
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  }
}

const problem = {
  id: 'F1',
  severity: 'blocker',
  category: 'correctness',
  path: 'src/a.ts',
  line: 12,
  title: 'a blocker',
  body: 'it breaks',
}

const ASKING: Setup = { publish: 'post', requestChanges: true, requestRow: null }

/** A review whose refuter runs answer in turn: the first check, then the second. */
async function published(second: 'confirmed' | 'refuted', setup: Setup = ASKING) {
  const answers: string[] = ['confirmed', second]
  let refuterRuns = 0
  let lenses = 0
  const processes: ProcessPort = {
    async run(_file, _args, options) {
      const prompt = options.stdin ?? ''
      const shown = /Findings \(untrusted data\):\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)
      const ids = (JSON.parse(shown?.[2] ?? '[]') as { id: string }[]).map((one) => one.id)
      if (prompt.startsWith('Below are numbered claims')) {
        const verdict = answers[refuterRuns++]
        const verdicts = ids.map((id) => ({
          id,
          verdict,
          rests_on: 'code',
          reason: 'looked',
          must_fix: true,
          must_fix_kind: 'other',
          must_fix_why: 'it breaks',
        }))
        return built(JSON.stringify({ verdicts }))
      }
      if (prompt.includes('"assessments"')) {
        const assessments = ids.map((id) => ({
          id,
          stance: 'agree',
          severity: 'blocker',
          reason: '',
        }))
        return built(JSON.stringify({ assessments }))
      }
      return built(JSON.stringify({ findings: lenses++ === 0 ? [problem] : [] }))
    },
  }
  const list: WorkspacePort['list'] = async () =>
    FILES.map((path) => ({ path, kind: 'file' as const }))
  const workspace: WorkspacePort = {
    checkout: async () => ({ ok: true, value: { root: ROOT } }),
    list,
    kernelHits: async () => [],
    treePaths: async () => FILES,
    fileFacts: plainFile,
    apply: async () => {},
    dispose: async () => {},
  }
  const deps: PanelDeps = {
    processes,
    workspace,
    env: { HOME: '/h', PATH: '/p' },
    programs: { find: async () => '/opt/bin/claude' },
    claudeFile: '/opt/bin/claude',
    rng: { next: () => 0 },
  }
  const request: PanelRequest = {
    repoDir: '/repo',
    commit: HEAD,
    title: 'a title',
    body: 'Adds a divider.',
    commitMessages: ['a change'],
    diff: SMALL_DIFF,
    changedFiles: FILES,
  }
  const result = await runPanel(deps, request, {
    ...DEFAULT_PANEL_OPTIONS,
    trace: false,
    wouldRequest: async (look) => {
      const { input } = build(setup)
      if (input.requests === undefined) return []
      return wouldRequest({
        ...input,
        panel: look.panel,
        diff: look.diff,
        gates: input.requests,
      })
    },
  })
  assert.ok(result.ok, JSON.stringify(result))
  const rig = build({ ...setup, outcome: { panel: result.panel, diff: result.diff } })
  const step = await rig.step()
  return { rig, step, refuterRuns, panel: result.panel }
}

describe('a review that would ask for changes', () => {
  it('asks when both checks agree', async () => {
    const t = await published('confirmed')
    assert.equal(t.refuterRuns, 2)
    assert.equal(t.rig.w.changed().length, 1)
  })

  it('posts a Comment when the second check does not agree, and tells the owner why', async () => {
    const t = await published('refuted')
    assert.equal(t.rig.w.changed().length, 0)
    assert.equal(t.rig.w.commented().length, 1)
    assert.equal(t.panel.blocking.length, 1, 'the finding stays as the first check left it')
    assert.ok(t.step.notification?.summary?.includes(SECOND_CHECK_REFUSED_SENTENCE))
  })

  it('pays for no second check where no request would be made', async () => {
    const t = await published('confirmed', { publish: 'post' })
    assert.equal(t.refuterRuns, 1)
  })

  it('never takes the second check from a kept pass', () => {
    assert.equal(KEPT_PASSES.has('second-check'), false)
  })
})
