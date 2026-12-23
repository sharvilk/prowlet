import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelOptions, PanelRequest } from '../../src/core/panel.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { plainFile } from '../fakes.js'
import { readOf, streamOf } from '../tripwireFixtures.js'

const ROOT = '/tmp/prowlet-ab12'
const SHA = 'c'.repeat(40)
const NEW = 'd'.repeat(40)

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/a.ts',
  '@@ -0,0 +1,3 @@',
  '+line 0',
  '+line 1',
  '+line 2',
  '',
].join('\n')

const ranOf = (stdout: string): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

const LENS = streamOf([readOf(`${ROOT}/src/a.ts`)])

/** Every pass costs 0.1 and answers with no findings, so a review is the lenses (and the trace and read pass when on). */
function run(
  files: readonly string[],
  options: Partial<PanelOptions>,
  stop?: { signal: AbortSignal; afterFirstPass: () => void },
) {
  const request: PanelRequest = {
    repoDir: '/repo',
    commit: SHA,
    title: 'Change things',
    body: 'Changes things.',
    commitMessages: ['feat: change things'],
    diff: files.map((file) => DIFF.replaceAll('src/a.ts', file)).join(''),
    changedFiles: [...files],
    ...(stop === undefined ? {} : { signal: stop.signal }),
  }
  let passes = 0
  const processes: ProcessPort = {
    async run() {
      if (++passes === 1) stop?.afterFirstPass()
      return ranOf(LENS)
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
    async readText() {
      return 'Plain words.\n'
    },
    async apply() {},
    async dispose() {},
  }
  return runPanel(
    {
      processes,
      workspace,
      env: { HOME: '/h', PATH: '/p' },
      programs: { find: async () => '/opt/bin/claude' },
      claudeFile: '/opt/bin/claude',
      rng: { next: () => 0 },
    },
    request,
    {
      ...DEFAULT_PANEL_OPTIONS,
      trace: false,
      lensesDisagree: 'hold',
      topup: 'never',
      readDocsAndTests: false,
      ...options,
    },
  ).then((result) => ({ result, passes: () => passes }))
}

/** A head check that counts its questions and answers each with the given function of its number. */
function asked(answer: (n: number) => string | null | Error) {
  const calls = { n: 0 }
  return {
    calls,
    headMoved: async () => {
      const reply = answer(++calls.n)
      if (reply instanceof Error) throw reply
      return reply
    },
  }
}

describe('a review stops between passes when its head moved', () => {
  it('stops before the second pass, pays for no more passes and keeps what the first cost', async () => {
    const head = asked(() => NEW)
    const { result, passes } = await run(['src/a.ts'], { headMoved: head.headMoved })
    assert.equal(passes(), 1)
    assert.equal(head.calls.n, 1)
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'head-moved')
    assert.equal(result.stage, 'intent')
    assert.equal(result.failure.spentUsd, 0.1)
    assert.equal(result.passUsage?.length, 1)
  })

  it('asks before every pass after the first, and runs them all while the head stands', async () => {
    const head = asked(() => null)
    const { result, passes } = await run(['src/a.ts'], { headMoved: head.headMoved })
    assert.ok(result.ok)
    assert.equal(passes(), 3)
    assert.equal(head.calls.n, 2)
  })

  it('asks nothing when no check is given', async () => {
    const { result, passes } = await run(['src/a.ts'], {})
    assert.ok(result.ok)
    assert.equal(passes(), 3)
  })

  it('goes on when the head cannot be read', async () => {
    const head = asked(() => new Error('GitHub is down'))
    const { result, passes } = await run(['src/a.ts'], { headMoved: head.headMoved })
    assert.ok(result.ok)
    assert.equal(passes(), 3)
    assert.equal(head.calls.n, 2)
  })

  it('finishes, without even asking, once half of the budget is spent', async () => {
    const head = asked(() => NEW)
    // the first pass cost 0.1, which is half of 0.2
    const { result, passes } = await run(['src/a.ts'], {
      headMoved: head.headMoved,
      totalBudgetUsd: 0.2,
    })
    assert.ok(result.ok)
    assert.equal(passes(), 3)
    assert.equal(head.calls.n, 0)
  })

  it('still stops while under half of a budget', async () => {
    const head = asked(() => NEW)
    const { result, passes } = await run(['src/a.ts'], {
      headMoved: head.headMoved,
      totalBudgetUsd: 0.21,
    })
    assert.ok(!result.ok && result.failure.kind === 'head-moved')
    assert.equal(passes(), 1)
  })

  it('with no budget, stops while the passes that ran weigh under half and finishes after', async () => {
    // passes: trace 4, correctness 3, intent 2, security 2, cross 1.5, verifier 2 (14.5; no tie-break, lenses_disagree
    // is hold). Before correctness 4 of 14.5 have run; before security 9 of 14.5 have, which is over half.
    const head = asked((n) => (n === 3 ? NEW : null))
    const { result, passes } = await run(['src/a.ts'], { headMoved: head.headMoved, trace: true })
    assert.ok(result.ok)
    assert.equal(passes(), 4)
    assert.equal(head.calls.n, 2, 'asked before the correctness and intent lenses only')
  })

  it('stops an optional pass too', async () => {
    const head = asked((n) => (n === 3 ? NEW : null))
    const { result, passes } = await run(['docs/guide.md'], {
      headMoved: head.headMoved,
      totalBudgetUsd: 100,
      readDocsAndTests: true,
      approvalPossible: true,
    })
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'head-moved')
    assert.equal(result.stage, 'reading')
    assert.equal(passes(), 3, 'the read pass was not started')
  })

  it('does not ask once the owner has stopped the review: the stop ends it, not the head', async () => {
    const stop = new AbortController()
    const head = asked(() => NEW)
    const { result } = await run(
      ['src/a.ts'],
      { headMoved: head.headMoved },
      {
        signal: stop.signal,
        afterFirstPass: () => stop.abort(),
      },
    )
    assert.equal(head.calls.n, 0)
    assert.ok(result.ok || result.failure.kind !== 'head-moved')
  })
})
