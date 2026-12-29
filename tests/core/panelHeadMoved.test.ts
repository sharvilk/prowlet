import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { headWatch } from '../../src/core/headWatch.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelOptions, PanelRequest } from '../../src/core/panel.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { FakeGithub, json } from '../fake-github.js'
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

/** A watch that answers how the pull request ended with the given function of the question's number. */
function ending(answer: (n: number) => 'closed' | 'merged' | null) {
  const calls = { n: 0 }
  return { calls, pullEnded: async () => answer(++calls.n) }
}

describe('a review whose pull request was closed or merged', () => {
  it('stops before the next pass when it was closed, and keeps what was spent', async () => {
    const watch = ending(() => 'closed')
    const { result, passes } = await run(['src/a.ts'], { pullEnded: watch.pullEnded })
    assert.equal(passes(), 1)
    assert.ok(!result.ok && result.failure.kind === 'pull-request-closed')
    assert.equal(result.failure.spentUsd, 0.1)
  })

  it('stops for a close however much of the budget was spent, where a moved head would not', async () => {
    const watch = ending((n) => (n === 2 ? 'closed' : null))
    const head = asked(() => null)
    const { result, passes } = await run(['src/a.ts'], {
      pullEnded: watch.pullEnded,
      headMoved: head.headMoved,
      totalBudgetUsd: 0.2,
    })
    assert.ok(!result.ok && result.failure.kind === 'pull-request-closed')
    assert.equal(passes(), 2)
    assert.equal(head.calls.n, 0, 'past half of the budget the head is not asked about')
  })

  it('stops an optional pass too', async () => {
    const watch = ending((n) => (n >= 3 ? 'closed' : null))
    const { result } = await run(['docs/guide.md'], {
      pullEnded: watch.pullEnded,
      totalBudgetUsd: 100,
      readDocsAndTests: true,
      approvalPossible: true,
    })
    assert.ok(!result.ok && result.failure.kind === 'pull-request-closed')
  })

  it('goes on when it was merged, without the head check and without the read pass', async () => {
    const head = asked(() => NEW)
    const docs = { totalBudgetUsd: 100, readDocsAndTests: true, approvalPossible: true }
    const open = await run(['docs/guide.md'], docs)
    const merged = await run(['docs/guide.md'], {
      ...docs,
      pullEnded: ending(() => 'merged').pullEnded,
      headMoved: head.headMoved,
    })
    assert.ok(open.result.ok && merged.result.ok)
    assert.equal(merged.passes(), open.passes() - 2, 'neither try of the read pass was started')
    assert.equal(head.calls.n, 0)
  })

  it('drops a top-up that only an approval needs, and keeps one set to always run', async () => {
    const two = ['src/a.ts', 'src/b.ts']
    const merged = ending(() => 'merged').pullEnded
    const lenses = (await run(two, { topup: 'never' })).passes()
    for (const [topup, extra] of [
      ['for_approval', 0],
      ['always', 2],
    ] as const) {
      const options = { topup, approvalPossible: true }
      // the file neither try opens is asked for twice
      assert.equal((await run(two, options)).passes(), lenses + 2, `${topup}, open`)
      const after = await run(two, { ...options, pullEnded: merged })
      assert.equal(after.passes(), lenses + extra, `${topup}, merged`)
    }
  })

  it('pays for no second reading of a merged one', async () => {
    let would = 0
    const { result, passes } = await run(['src/a.ts'], {
      trace: true,
      traceEffort: 'low',
      approvalTraceEffort: 'xhigh',
      wouldApprove: async () => {
        would++
        return true
      },
      pullEnded: ending(() => 'merged').pullEnded,
    })
    assert.ok(result.ok)
    assert.equal(would, 1)
    assert.equal(result.panel.deepTrace, 'not_run')
    assert.equal(passes(), 4, 'the trace and the three lenses')
  })

  it('counts a watch that fails as open', async () => {
    const { result, passes } = await run(['src/a.ts'], {
      pullEnded: () => Promise.reject(new Error('GitHub is down')),
    })
    assert.ok(result.ok)
    assert.equal(passes(), 3)
  })
})

/** The real watch over a pull request that stays open and unchanged, with every read counted. */
function realWatch() {
  const gh = new FakeGithub().on(
    '/repos/acme/api/pulls/7$',
    json(200, { state: 'open', merged: false, head: { sha: SHA } }),
  )
  const watch = headWatch({
    http: gh,
    sleep: (_ms, signal) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
    owner: 'acme',
    name: 'api',
    number: 7,
    head: SHA,
  })
  return { gh, watch }
}

describe('what a review of an open pull request reads of GitHub', () => {
  const cases: [string, readonly string[], Partial<PanelOptions>][] = [
    ['the lenses', ['src/a.ts'], {}],
    ['a read pass', ['docs/guide.md'], { readDocsAndTests: true, approvalPossible: true }],
    ['a top-up', ['src/a.ts', 'src/b.ts'], { topup: 'for_approval', approvalPossible: true }],
    [
      'a second reading',
      ['src/a.ts'],
      {
        trace: true,
        traceEffort: 'low',
        approvalTraceEffort: 'xhigh',
        wouldApprove: async () => true,
      },
    ],
  ]
  for (const [what, files, options] of cases) {
    it(`is one read per question of its head, as before, with ${what}`, async () => {
      const alone = realWatch()
      const both = realWatch()
      // a budget far from half spent, so that the head is asked about at every boundary in both runs
      const spend = { ...options, totalBudgetUsd: 100 }
      await run(files, { ...spend, headMoved: alone.watch })
      await run(files, { ...spend, headMoved: both.watch, pullEnded: both.watch.ended })
      assert.ok(alone.gh.calls.length > 0)
      assert.equal(both.gh.calls.length, alone.gh.calls.length)
    })
  }

  it('still stops for a head that moved, from the one read', async () => {
    const { gh, watch } = realWatch()
    gh.on(
      '/repos/acme/api/pulls/7$',
      json(200, { state: 'open', merged: false, head: { sha: NEW } }),
    )
    const { result } = await run(['src/a.ts'], { headMoved: watch, pullEnded: watch.ended })
    assert.ok(!result.ok && result.failure.kind === 'head-moved')
    assert.equal(gh.calls.length, 1)
  })
})

describe('a pull request closed during the second reading', () => {
  it('ends the review there', async () => {
    let passes = 0
    const { result } = await run(['src/a.ts'], {
      trace: true,
      traceEffort: 'low',
      approvalTraceEffort: 'xhigh',
      wouldApprove: async () => {
        passes++
        return true
      },
      pullEnded: async () => (passes > 0 ? 'closed' : null),
    })
    assert.ok(!result.ok && result.failure.kind === 'pull-request-closed')
  })
})
