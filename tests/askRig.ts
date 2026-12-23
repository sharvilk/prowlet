// A scripted world for answering a chat question: a stored review record, a fake GitHub, a fake clone and checkout,
// and a `claude` that is a queue of canned streams. Every call is kept so a test can say what was and was not done.

import type { AskStore } from '../src/core/askContext.js'
import type { AskDeps } from '../src/core/askRun.js'
import { NO_LIMITS } from '../src/core/limits.js'
import type { StoredNotification } from '../src/core/notifications.js'
import type { ProcessPort, Ran, StartOptions } from '../src/core/ports.js'
import type { RepoOutcome, RepoReader } from '../src/core/repoPort.js'
import { createReserve } from '../src/core/reserve.js'
import type { WorkspacePort } from '../src/core/runner.js'
import type { StoredReviewRecord, WatchStore } from '../src/core/watch-ports.js'
import { INITIAL_WATCH_STATE } from '../src/core/watch-types.js'
import type { QueuedJob, WatchState } from '../src/core/watch-types.js'
import { FakeGithub, json } from './fake-github.js'
import { fixedClock, plainFile } from './fakes.js'
import { pullJson, sha } from './fixtures/github.js'

export const REPO = 'acme/api'
export const NUMBER = 7
export const HEAD = sha(0xa1)
export const BASE = sha(0xb1)
export const ROOT = '/tmp/prowlet-ab12'
export const CHANGED = ['src/retry.ts', 'src/other.ts', 'src/my file#1.ts']
const BASE_PATH = `/repos/${REPO}`

export const record = (over: Partial<StoredReviewRecord> = {}): StoredReviewRecord => ({
  jobId: 1,
  repo: REPO,
  number: NUMBER,
  headSha: HEAD,
  baseSha: BASE,
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings: [
    {
      id: 'f1',
      severity: 'major',
      category: 'correctness',
      file: 'src/retry.ts',
      line: 42,
      endLine: null,
      text: 'The retry never stops on a 4xx.',
      kept: true,
      lens: 'correctness',
      verdict: 'confirmed',
    },
  ],
  draftText: 'One major finding.',
  coverage: { readInFull: ['src/retry.ts'], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'comment',
  reviewId: 9,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: Date.parse('2026-12-01T10:00:00Z'),
  ...over,
})

const notice = (): StoredNotification =>
  ({
    kind: 'needs_you',
    jobId: 1,
    repo: REPO,
    number: NUMBER,
    headSha: HEAD,
    title: 't',
    summary: 'A code owner has to look at this change.',
    counts: null,
    reviewId: null,
    condition: null,
    episode: null,
    dry: false,
    createdAt: 1,
    id: 1,
    notifiedAt: null,
    attempts: 0,
    retryAt: null,
    lastTouchedAt: null,
    reminded: false,
    reminderOf: null,
    touchRetryAt: null,
  }) as StoredNotification

/** The names a store may be asked for during a question; every one only reads. */
export const READS = [
  'getLatestReviewRecord',
  'listOutcomes',
  'listDismissals',
  'pullSince',
  'listOpenApprovalHolds',
  'newestChangeRequest',
  'listPullNotifications',
  'listPullJobs',
  'getState',
]

export type SpyStore = AskStore & Pick<WatchStore, 'getState'> & { asked: string[] }

export function spyStore(
  rec: StoredReviewRecord | null = record(),
  state: Partial<WatchState> = {},
): SpyStore {
  const asked: string[] = []
  const base: AskStore & Pick<WatchStore, 'getState'> = {
    getLatestReviewRecord: () => rec,
    listOutcomes: () => [],
    listDismissals: () => [],
    pullSince: () => ({ seen: null, jobs: [] }),
    listOpenApprovalHolds: () => [],
    newestChangeRequest: () => null,
    listPullNotifications: () => [notice()],
    listPullJobs: () =>
      [{ id: 1, via: 'user', ownerRequested: true, requestSpent: false }] as unknown as QueuedJob[],
    getState: () => ({ ...INITIAL_WATCH_STATE, ...state }),
  }
  // Any property that is not one of the reads is a write the question must never make.
  return new Proxy(base as SpyStore, {
    get(target, name) {
      asked.push(String(name))
      if (name === 'asked') return asked
      return (target as unknown as Record<string, unknown>)[String(name)]
    },
  })
}

export type Setup = {
  comments?: unknown[]
  lines?: unknown[]
  reviews?: unknown[]
  body?: string
  head?: string
  state?: 'open' | 'closed'
  /** Every GitHub read answers this status. */
  down?: number
}

export function github(setup: Setup = {}): FakeGithub {
  const fake = new FakeGithub()
  if (setup.down !== undefined) {
    fake.on('/', json(setup.down, { message: 'down' }))
    return fake
  }
  fake.on(`${BASE_PATH}/`, json(404, { message: 'Not Found' }))
  fake.on(`${BASE_PATH}/pulls/${NUMBER}$`, () =>
    json(
      200,
      pullJson({
        repo: REPO,
        number: NUMBER,
        head: setup.head ?? HEAD,
        base: BASE,
        body: setup.body ?? 'Adds a retry helper.',
        state: setup.state ?? 'open',
        users: ['riley-owner'],
      }) as object,
    ),
  )
  fake.on(`${BASE_PATH}/commits/`, json(200, { total_count: 0, check_runs: [], statuses: [] }))
  fake.on(`${BASE_PATH}/issues/${NUMBER}/comments`, json(200, setup.comments ?? []))
  fake.on(`${BASE_PATH}/pulls/${NUMBER}/comments`, json(200, setup.lines ?? []))
  fake.on(`${BASE_PATH}/pulls/${NUMBER}/reviews`, json(200, setup.reviews ?? []))
  return fake
}

export const comment = (id: number, body: string, login = 'octocat') => ({
  id,
  body,
  created_at: '2026-12-01T11:00:00Z',
  html_url: `https://github.com/${REPO}/pull/${NUMBER}#issuecomment-${id}`,
  user: { login },
})

export const DIFF = [
  'diff --git a/src/retry.ts b/src/retry.ts',
  '--- a/src/retry.ts',
  '+++ b/src/retry.ts',
  '+const x = 1',
  '',
].join('\n')

export type Repos = RepoReader & { calls: string[]; released: { count: number } }

export function repos(
  over: Partial<{ prepare: RepoOutcome<string>; paths: RepoOutcome<string[]>; diff: string }> = {},
): Repos {
  const calls: string[] = []
  const released = { count: 0 }
  return {
    calls,
    released,
    async release() {
      released.count += 1
    },
    async prepare() {
      calls.push('prepare')
      return over.prepare ?? { ok: true, value: '/clones/acme/api.git' }
    },
    async diff() {
      calls.push('diff')
      return { ok: true, value: over.diff ?? DIFF }
    },
    async changedFiles() {
      calls.push('changedFiles')
      return over.paths ?? { ok: true, value: [...CHANGED] }
    },
  }
}

/** A `result` line that ends a stream; `result` is the model's whole reply text. */
export function resultLine(result: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
    total_cost_usd: 0.1,
    ...over,
  })
}

export const init = JSON.stringify({ type: 'system', subtype: 'init' })

/** A stream with the given tool calls (each answered ok or refused), then the result line. */
export function stream(
  result: string,
  steps: { tool: string; input: Record<string, unknown>; ok: boolean }[] = [],
  over: Record<string, unknown> = {},
): string {
  const lines: string[] = [init]
  steps.forEach((step, i) => {
    lines.push(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: `t${i}`, name: step.tool, input: step.input }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: `t${i}`, is_error: !step.ok, content: 'x' },
          ],
        },
      }),
    )
  })
  lines.push(resultLine(result, over))
  return lines.join('\n')
}

export type Source = Record<string, unknown>

export const answerText = (answer: string, sources: Source[] = [], cannotTell = false): string =>
  JSON.stringify({ answer, sources, cannot_tell: cannotTell })

export type Reply = string | { stdout: string; over?: Partial<Ran>; after?: () => void }

export type Rig = {
  deps: AskDeps
  github: FakeGithub
  store: SpyStore
  repos: Repos
  runs: { file: string; args: readonly string[]; options: StartOptions }[]
  checkouts: { commit: string; only: readonly string[] | undefined }[]
  disposed: string[]
  emptied: { made: number; removed: number }
  clock: ReturnType<typeof fixedClock>
  /** Everything that touched GitHub other than a GET: always empty. */
  nonGet: string[]
  left: () => number
}

export type RigOptions = {
  replies?: Reply[]
  setup?: Setup
  record?: StoredReviewRecord | null
  state?: Partial<WatchState>
  repos?: Parameters<typeof repos>[0]
  env?: Record<string, string>
  budgetUsd?: number | null
  model?: string | null
  effort?: AskDeps['effort']
  timeoutMs?: number
  lineCounts?: Record<string, number>
  emptyFolder?: 'ok' | 'none'
  limits?: Partial<typeof NO_LIMITS>
}

export function rig(options: RigOptions = {}): Rig {
  const runs: Rig['runs'] = []
  const checkouts: Rig['checkouts'] = []
  const disposed: string[] = []
  const emptied = { made: 0, removed: 0 }
  const clock = fixedClock(Date.parse('2026-12-02T09:00:00Z'))
  const queue = [...(options.replies ?? [])]
  const processes: ProcessPort = {
    async run(file, args, startOptions) {
      runs.push({ file, args, options: startOptions })
      const next = queue.shift()
      if (next === undefined) throw new Error('unexpected run')
      const reply = typeof next === 'string' ? { stdout: next } : next
      reply.after?.()
      return {
        exit: { code: 0, signal: null },
        stdout: reply.stdout,
        stderr: '',
        timedOut: false,
        aborted: false,
        killed: false,
        truncated: false,
        ...('over' in reply ? reply.over : {}),
      } satisfies Ran
    },
  }
  const workspace: WorkspacePort = {
    async checkout(_dir, commit, _signal, opts) {
      checkouts.push({ commit, only: opts?.only })
      return { ok: true, value: { root: ROOT } }
    },
    async list() {
      return CHANGED.map((path) => ({ path, kind: 'file' as const }))
    },
    async kernelHits() {
      return []
    },
    async treePaths() {
      return [...CHANGED]
    },
    fileFacts: plainFile,
    async apply() {},
    async dispose(root) {
      disposed.push(root)
    },
  }
  const fake = github(options.setup)
  const nonGet: string[] = []
  const http = new Proxy(fake, {
    get(target, name) {
      if (name !== 'get' && name !== 'calls' && name !== 'paths') nonGet.push(String(name))
      const value = (target as unknown as Record<string | symbol, unknown>)[name]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const store = spyStore(options.record === undefined ? record() : options.record, options.state)
  const repoReader = repos(options.repos)
  const counts = options.lineCounts ?? {
    'src/retry.ts': 50,
    'src/other.ts': 10,
    'src/my file#1.ts': 5,
  }
  const deps: AskDeps = {
    store,
    http,
    reserve: createReserve({ clock, limit: () => null }),
    repos: repoReader,
    limits: { ...NO_LIMITS, ...options.limits },
    holdSettings: {},
    processes,
    workspace,
    env: { HOME: '/Users/x', PATH: '/p', ...options.env },
    programs: { find: async () => '/opt/bin/claude' },
    claudeFile: '/opt/bin/claude',
    lines: { lineCount: async (_root, path) => counts[path] ?? null },
    async emptyFolder() {
      if (options.emptyFolder === 'none') return null
      emptied.made += 1
      return {
        dir: '/tmp/prowlet-empty',
        remove: async () => {
          emptied.removed += 1
        },
      }
    },
    clock,
    model: options.model === undefined ? null : options.model,
    effort: options.effort ?? 'medium',
    budgetUsd: options.budgetUsd === undefined ? null : options.budgetUsd,
    timeoutMs: options.timeoutMs ?? 600_000,
    timeZone: 'America/Los_Angeles',
  }
  return {
    deps,
    github: fake,
    store,
    repos: repoReader,
    runs,
    checkouts,
    disposed,
    emptied,
    clock,
    nonGet,
    left: () => queue.length,
  }
}
