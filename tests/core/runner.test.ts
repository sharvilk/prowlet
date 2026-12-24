import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { fail } from '../../src/core/engineTypes.js'
import type { ProcessPort, Ran, StartOptions } from '../../src/core/ports.js'
import { DEFAULT_PANEL_OPTIONS } from '../../src/core/panel.js'
import { runPanelWithoutTrace as runPanel } from '../legacyPanel.js'
import type { PanelRequest } from '../../src/core/panel.js'
import type { ReviewDeps, WorkspacePort } from '../../src/core/runner.js'
import type { SanitizeAction, TreeEntry } from '../../src/core/sanitize.js'
import { plainFile } from '../fakes.js'
import { SMALL_DIFF } from '../findingFixtures.js'

const SHA = 'b'.repeat(40)
const request: PanelRequest = {
  repoDir: '/repo',
  commit: SHA,
  title: 't',
  body: '',
  commitMessages: [],
  diff: SMALL_DIFF,
  changedFiles: ['src/a.ts', 'src/b.ts'],
}

const streamOf = (result: string, cost: number, reads: string[]): string =>
  [
    { type: 'system', subtype: 'init' },
    ...reads.flatMap((path, i) => [
      {
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: path } }],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: `t${i}`, is_error: false, content: 'body' },
          ],
        },
      },
    ]),
    { type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: cost },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')

const ok = (
  result: string,
  cost = 0.1,
  reads: string[] = ['/tmp/tree/src/a.ts', '/tmp/tree/src/b.ts'],
): Ran => ({
  exit: { code: 0, signal: null },
  stdout: streamOf(result, cost, reads),
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

type Calls = { file: string; args: readonly string[]; options: StartOptions }[]

function setup(
  replies: (Ran | Error)[],
  tree: TreeEntry[] = [
    { path: 'CLAUDE.md', kind: 'file' },
    { path: 'src/a.ts', kind: 'file' },
    { path: 'src/b.ts', kind: 'file' },
  ],
) {
  const calls: Calls = []
  const log: string[] = []
  let current = tree
  const hits: string[] = []
  const lookups: { name: string; pathValue: string; excludeRoot: string | undefined }[] = []
  let found: string | undefined = '/opt/bin/claude'
  const processes: ProcessPort = {
    async run(file, args, options) {
      calls.push({ file, args, options })
      const next = replies.shift()
      if (next === undefined) throw new Error('unexpected run')
      if (next instanceof Error) throw next
      return next
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      log.push('checkout')
      return { ok: true, value: { root: '/tmp/tree' } }
    },
    async list() {
      log.push('list')
      return current
    },
    async apply(_root, actions: readonly SanitizeAction[]) {
      log.push(`apply:${actions.length}`)
      current = current.map((e) =>
        e.path === 'CLAUDE.md' ? { ...e, path: 'prowlet-inert-CLAUDE.md' } : e,
      )
    },
    async kernelHits() {
      return hits
    },
    async treePaths() {
      return current.map((entry) => entry.path)
    },
    fileFacts: plainFile,
    async dispose() {
      log.push('dispose')
    },
  }
  const deps: ReviewDeps = {
    processes,
    workspace,
    env: { HOME: '/h', PATH: '/p', GH_TOKEN: 'secret', ANTHROPIC_API_KEY: 'k' },
    programs: {
      async find(name, pathValue, excludeRoot) {
        lookups.push({ name, pathValue, excludeRoot })
        return found
      },
    },
  }
  return { deps, calls, log, workspace, hits, lookups, notFound: () => (found = undefined) }
}

const NOTHING = '{"findings":[]}'
/** The two lens passes of a clean pull request. */
const cleanLenses = (): Ran[] => [ok(NOTHING), ok(NOTHING)]

const runOn = (
  deps: ReviewDeps,
  over: Partial<PanelRequest> = {},
  options = DEFAULT_PANEL_OPTIONS,
) => runPanel({ ...deps, rng: { next: () => 0 } }, { ...request, ...over }, options)

// The checkout, sanitizing, `claude` lookup and pass plumbing every panel run shares (runner.ts).
describe('the shared run plumbing, through the panel', () => {
  it('sanitizes, runs the lens passes in the checkout, then cleans up', async () => {
    const { deps, calls, log } = setup(cleanLenses())
    const r = await runOn(deps)
    assert.ok(r.ok, JSON.stringify(r))
    assert.deepEqual(log, ['checkout', 'list', 'apply:1', 'list', 'list', 'dispose'])
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.options.cwd, '/tmp/tree')
    assert.equal(r.panel.gate, 'PASS')
  })

  it('carries the diff it read on the result', async () => {
    const { deps } = setup(cleanLenses())
    const r = await runOn(deps)
    assert.ok(r.ok)
    assert.equal(r.diff, SMALL_DIFF)
  })

  it('refuses a commit that is not 40 hex digits before touching anything', async () => {
    const { deps, log } = setup([])
    const r = await runOn(deps, { commit: 'main' })
    assert.deepEqual(r.ok, false)
    assert.deepEqual(log, [])
  })

  it('fails closed when the checkout fails, and runs no model', async () => {
    const { deps, calls } = setup([])
    deps.workspace.checkout = async () => fail('checkout-failed', 'no such commit')
    const r = await runOn(deps)
    assert.ok(!r.ok && r.stage === 'workspace' && r.failure.kind === 'checkout-failed')
    assert.equal(calls.length, 0)
  })

  it('fails closed, and still cleans up, when the sanitizer leaves something behind', async () => {
    const { deps, calls, log } = setup([], [{ path: 'CLAUDE.md', kind: 'file' }])
    deps.workspace.apply = async () => undefined
    const r = await runOn(deps)
    assert.ok(!r.ok && r.failure.kind === 'sanitize-failed')
    assert.equal(calls.length, 0)
    assert.equal(log.at(-1), 'dispose')
  })

  it('fails closed when the workspace throws', async () => {
    const { deps, log } = setup([])
    deps.workspace.list = async () => {
      throw new Error('disk gone')
    }
    const r = await runOn(deps)
    assert.ok(
      !r.ok &&
        r.failure.kind === 'checkout-failed' &&
        r.failure.detail === 'the tree could not be sanitized (unknown)',
    )
    assert.equal(log.at(-1), 'dispose')
  })

  const badRuns: [string, Ran | Error, string][] = [
    ['an unparseable answer', ok('looks fine to me'), 'bad-findings'],
    [
      'a timeout',
      { ...ok('x'), timedOut: true, exit: { code: null, signal: 'SIGTERM' } },
      'timeout',
    ],
    ['truncated output', { ...ok('x'), truncated: true }, 'truncated'],
    ['a program that did not start', new Error('spawn claude ENOENT'), 'spawn-failed'],
  ]
  for (const [name, reply, kind] of badRuns) {
    it(`fails closed in the first lens pass on ${name}, and cleans up`, async () => {
      // an unreadable answer is asked for once more, so it takes two
      const replies = kind === 'bad-findings' ? [reply, reply] : [reply]
      const most = replies.length
      const { deps, log, calls } = setup(replies)
      const r = await runOn(deps)
      assert.ok(!r.ok && r.stage === 'correctness' && r.failure.kind === kind)
      assert.equal(log.at(-1), 'dispose')
      assert.ok(calls.length <= most, 'no later pass ran')
    })
  }

  it('passes the abort signal, the timeout and the grace period to the process port', async () => {
    const { deps, calls } = setup(cleanLenses())
    const controller = new AbortController()
    await runOn(
      deps,
      { signal: controller.signal },
      { ...DEFAULT_PANEL_OPTIONS, lensTimeoutMs: 1234, graceMs: 77 },
    )
    assert.equal(calls[0]?.options.signal, controller.signal)
    assert.equal(calls[0]?.options.timeoutMs, 1234)
    assert.equal(calls[0]?.options.graceMs, 77)
  })

  it('keeps a finished result and says so when the workspace cannot be removed', async () => {
    const { deps } = setup(cleanLenses())
    deps.workspace.dispose = async () => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    const r = await runOn(deps)
    assert.ok(r.ok)
    assert.equal(r.cleanupWarning, 'the workspace was not removed (EBUSY)')
  })

  it('keeps a failure and says so when the workspace cannot be removed either', async () => {
    const { deps } = setup([ok('nonsense'), ok('nonsense')])
    deps.workspace.dispose = async () => {
      throw new Error('busy')
    }
    const r = await runOn(deps)
    assert.ok(!r.ok && r.failure.kind === 'bad-findings')
    assert.equal(r.cleanupWarning, 'the workspace was not removed (unknown)')
  })

  it('turns an exception from the checkout into a typed failure', async () => {
    const { deps } = setup([])
    deps.workspace.checkout = async () => {
      throw new Error('disk full')
    }
    const r = await runOn(deps)
    assert.ok(
      !r.ok &&
        r.failure.kind === 'checkout-failed' &&
        r.failure.detail === 'the review failed unexpectedly (unknown)',
    )
    assert.equal(r.cleanupWarning, undefined)
  })

  it('fails closed when the file system opens an instruction name the listing did not show', async () => {
    const { deps, calls, hits } = setup([])
    hits.push('src/AGENTS.md')
    const r = await runOn(deps)
    assert.ok(
      !r.ok &&
        r.failure.kind === 'sanitize-failed' &&
        r.failure.detail === '1 instruction file was left after cleaning',
    )
    assert.equal(calls.length, 0)
  })

  it('hands the abort signal to the checkout', async () => {
    const { deps } = setup([])
    let seen: AbortSignal | undefined
    deps.workspace.checkout = async (_repo, _commit, signal) => {
      seen = signal
      return fail('aborted', 'the review was cancelled')
    }
    const controller = new AbortController()
    const r = await runOn(deps, { signal: controller.signal })
    assert.equal(seen, controller.signal)
    assert.ok(!r.ok && r.failure.kind === 'aborted')
  })
})

describe('the shared run plumbing: which claude is started', () => {
  it('looks claude up by name on the cleaned PATH, outside the workspace, and starts the absolute path', async () => {
    const { deps, calls, lookups } = setup(cleanLenses())
    deps.env = { ...deps.env, PATH: ':.:bin:/p:/q:' }
    const r = await runOn(deps)
    assert.ok(r.ok)
    assert.deepEqual(lookups, [{ name: 'claude', pathValue: '/p:/q', excludeRoot: '/tmp/tree' }])
    assert.equal(calls[0]?.file, '/opt/bin/claude')
    assert.equal(calls[0]?.options.env.PATH, '/p:/q')
  })

  it('is a spawn failure, and starts nothing, when claude is not in an absolute PATH folder', async () => {
    const { deps, calls, log, notFound } = setup([])
    notFound()
    const r = await runOn(deps)
    assert.ok(!r.ok && r.failure.kind === 'spawn-failed' && r.stage === 'correctness')
    assert.equal(calls.length, 0)
    assert.equal(log.at(-1), 'dispose')
  })

  it('starts an absolute claudeFile as it is, without a lookup', async () => {
    const { deps, calls, lookups } = setup(cleanLenses())
    const r = await runOn({ ...deps, claudeFile: '/x/claude' })
    assert.ok(r.ok)
    assert.deepEqual(lookups, [])
    assert.equal(calls[0]?.file, '/x/claude')
  })
})
