// The whole way: the panel runs with a scripted `claude`, the publish step says whether a request would be made,
// and the result is published over a scripted GitHub.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { SECOND_CHECK_REFUSED_SENTENCE } from '../../src/core/changeRequest.js'
import { fingerprintOf } from '../../src/core/earlierFindings.js'
import { KEPT_PASSES } from '../../src/core/keptPasses.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelDeps, PanelRequest } from '../../src/core/panel.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { wouldRequest } from '../../src/core/publishStep.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { MIN, REQUESTS, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { BootOptions, World } from '../crashRig.js'
import { plainFile } from '../fakes.js'
import { SMALL_DIFF, finding } from '../findingFixtures.js'
import { atHead, panelReview } from '../panelFixtures.js'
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

/** The same through a whole turn of the service: the turn hands the panel the hook, over its own ledger and settings. */
describe('a whole turn', () => {
  const A = finding('A', { severity: 'blocker', title: 'A loses data', line: 11 })
  const B = finding('B', { severity: 'blocker', title: 'B breaks login', line: 12 })
  let folder: string
  let w: World
  beforeEach(() => {
    folder = newFolder()
    w = world(folder)
  })
  afterEach(() => {
    for (const store of w.opened) {
      try {
        store.close()
      } catch {
        // already closed
      }
    }
    rmSync(folder, { recursive: true, force: true })
  })

  /** A reviewer that does what the panel does with the hook: it asks, and marks what the second check agrees on. */
  const reviewer = (agree: string[], asked: string[][]): NonNullable<BootOptions['reviewer']> => {
    return async ({ earlier, wouldRequest }) => {
      const still = earlier.length === 0 ? [A, B] : [B]
      const spec = panelReview({
        kept: still,
        ...(earlier.length === 0
          ? {}
          : {
              earlier: {
                entries: earlier.map((one) => ({
                  key: one.key,
                  title: one.title,
                  path: one.path,
                  severity: 'blocker' as const,
                  status: one.title === B.title ? ('still' as const) : ('fixed' as const),
                  cited: `${one.path}:1`,
                })),
              },
              lenses: ['correctness', 'intent', 'followup' as never],
            }),
      })
      // the panel answers for the commit it read
      const run = atHead(w.state.head, spec)
      assert.ok(run.ok)
      for (const one of run.panel.blocking) delete one.confirmedTwice
      const wanted = (await wouldRequest?.({ panel: run.panel, diff: run.diff })) ?? []
      const ids = new Set(wanted.map((one) => one.id))
      const judged = run.panel.blocking.filter((one) => ids.has(one.id))
      asked.push(judged.map((one) => one.title))
      for (const one of judged) {
        if (agree.includes(one.title)) one.confirmedTwice = true
        else one.secondAnswer = 'refused'
      }
      if (judged.length > 0) run.panel.secondCheck = 'done'
      return run
    }
  }

  it('asks on what both checks agreed, and takes it back when only what one refused is left', async () => {
    const asked: string[][] = []
    const seed = await boot(w, {})
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    const first = await boot(w, { reviewer: reviewer([A.title], asked) })
    await first.start(REQUESTS, 2)
    assert.deepEqual(asked, [[A.title, B.title]])
    assert.deepEqual(
      w.reviews.map((one) => one.state),
      ['CHANGES_REQUESTED'],
    )

    w.state.head = 'd'.repeat(40)
    w.clock.set(w.clock.now() + 60 * MIN)
    const next = await boot(w, { reviewer: reviewer([], asked), advance: () => 6 * MIN })
    await next.start(REQUESTS, 12)
    assert.deepEqual(asked.slice(1), [[B.title]])
    assert.deepEqual(
      w.reviews.map((one) => one.state),
      ['DISMISSED', 'COMMENTED'],
    )
  })

  it('taken back once the owner set its own problem aside and a check refused the other, and does not say that it is gone', async () => {
    const asked: string[][] = []
    const seed = await boot(w, {})
    seed.store.pinRepository('acme/api', '5001', T0)
    enqueue(seed.store)
    let setAside = false
    /** A stays in the commit until the end; the owner's word is what ends the request. */
    const stays: NonNullable<BootOptions['reviewer']> = async ({ wouldRequest: ask }) => {
      const spec = panelReview({
        kept: setAside ? [B] : [A, B],
        ...(setAside ? { dismissed: [{ finding: A, at: w.clock.now() }] } : {}),
        lenses: ['correctness', 'intent', 'followup' as never],
      })
      const run = atHead(w.state.head, spec)
      assert.ok(run.ok)
      for (const one of run.panel.blocking) delete one.confirmedTwice
      const wanted = (await ask?.({ panel: run.panel, diff: run.diff })) ?? []
      const judged = run.panel.blocking.filter((one) => wanted.some(({ id }) => id === one.id))
      asked.push(judged.map((one) => one.title))
      for (const one of judged) {
        if (one.title === A.title) one.confirmedTwice = true
        else one.secondAnswer = 'refused'
      }
      if (judged.length > 0) run.panel.secondCheck = 'done'
      return run
    }
    const push = async (head: string): Promise<void> => {
      w.state.head = head.repeat(40)
      w.clock.set(w.clock.now() + 60 * MIN)
      const next = await boot(w, { reviewer: stays, advance: () => 6 * MIN })
      await next.start(REQUESTS, 12)
    }
    const first = await boot(w, { reviewer: stays })
    await first.start(REQUESTS, 2)
    await push('d')
    assert.deepEqual(
      asked,
      [[A.title, B.title], []],
      'its own problem is still there: nothing to decide',
    )
    first.store.dismissFinding({
      repo: 'acme/api',
      number: 1,
      fingerprint: fingerprintOf(A.path, A.category, A.title),
      title: A.title,
      reason: 'fine as it is',
      severity: 'blocker',
      security: false,
      headSha: w.state.head,
      now: w.clock.now(),
    })
    setAside = true
    await push('e')
    assert.deepEqual(asked.slice(2), [[B.title]])
    assert.equal(w.reviews[0]?.state, 'DISMISSED')
    const last = w.reviews.at(-1)?.body ?? ''
    assert.match(last, /none of the problems it rested on is a reason to ask for changes now/)
    assert.doesNotMatch(last, /not in this commit/)
  })
})
