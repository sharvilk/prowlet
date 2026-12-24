// A small run of the whole panel over one file, with the answers of each pass given: for the tests of what the refuter
// and the follow-up check say about fixing a finding before the merge.

import assert from 'node:assert/strict'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../src/core/panel.js'
import type { PanelOptions, PanelRequest } from '../src/core/panel.js'
import type { PanelResult } from '../src/core/panelResult.js'
import type { ProcessPort, Ran } from '../src/core/ports.js'
import type { WorkspacePort } from '../src/core/runner.js'
import { plainFile } from './fakes.js'
import { readOf, streamOf } from './tripwireFixtures.js'

const ROOT = '/tmp/prowlet-ab12'
export const PATH = 'src/a.ts'

const DIFF = [
  `diff --git a/${PATH} b/${PATH}`,
  'new file mode 100644',
  '--- /dev/null',
  `+++ b/${PATH}`,
  '@@ -0,0 +1,3 @@',
  '+line 0',
  '+line 1',
  '+line 2',
  '',
].join('\n')

/** A pass answer: the text it ends with, after opening the changed file unless told not to. */
export const answered = (result: string, opens = true): string =>
  streamOf(opens ? [readOf(`${ROOT}/${PATH}`)] : [], result)

export type Replies = {
  correctness?: string
  cross?: string
  /** One answer for every refuter pass, or one for each in turn. */
  verify?: string | string[]
  /** The same for the follow-up check. */
  followup?: string | string[]
}

export async function panelWith(
  replies: Replies,
  options: Partial<PanelOptions> = {},
  over: Partial<PanelRequest> = {},
): Promise<{ panel: PanelResult; prompts: string[] }> {
  const prompts: string[] = []
  const none = answered('{"findings":[]}')
  /** The answers in turn; the last one stays. */
  const inTurn = (given: string | string[] | undefined): (() => string | undefined) => {
    const left = typeof given === 'string' ? [given] : [...(given ?? [])]
    return () => (left.length > 1 ? left.shift() : left[0])
  }
  const verdict = inTurn(replies.verify)
  const followup = inTurn(replies.followup)
  const processes: ProcessPort = {
    async run(_file, _args, start) {
      const prompt = start.stdin ?? ''
      prompts.push(prompt)
      const reply = prompt.includes('an earlier review of this pull request reported')
        ? followup()
        : prompt.includes('Below are findings reported on one pull request')
          ? replies.cross
          : prompt.includes('You are a skeptical checker')
            ? verdict()
            : prompt.startsWith('You are reviewing one pull request for correctness')
              ? (replies.correctness ?? none)
              : none
      const ran: Ran = {
        exit: { code: 0, signal: null },
        stdout: reply ?? none,
        stderr: '',
        timedOut: false,
        aborted: false,
        killed: false,
        truncated: false,
      }
      return ran
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
    },
    async list() {
      return [{ path: PATH, kind: 'file' as const }]
    },
    async kernelHits() {
      return []
    },
    async treePaths() {
      return [PATH]
    },
    fileFacts: plainFile,
    async readText() {
      return 'Plain words.\n'
    },
    async apply() {},
    async dispose() {},
  }
  const request: PanelRequest = {
    repoDir: '/repo',
    commit: 'c'.repeat(40),
    title: 'Change things',
    body: 'Changes things.',
    commitMessages: ['feat: change things'],
    diff: DIFF,
    changedFiles: [PATH],
    ...over,
  }
  const result = await runPanel(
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
      ...options,
    },
  )
  assert.ok(result.ok, JSON.stringify(result))
  return { panel: result.panel, prompts }
}

/** The correctness lens reporting one finding of this severity. */
export const reporting = (severity: string): string =>
  answered(
    JSON.stringify({
      findings: [
        {
          id: 'f1',
          severity,
          category: 'correctness',
          path: PATH,
          line: 1,
          title: 'A small thing',
          body: 'It goes wrong.',
        },
      ],
    }),
  )

export const AGREED = answered(
  '{"assessments":[{"id":"F1","stance":"agree","severity":"minor","reason":""}]}',
)

/** The refuter confirming F1, with whatever else the answer says about it. */
export const confirming = (more: Record<string, unknown>, opens = true): string =>
  answered(
    JSON.stringify({
      verdicts: [
        { id: 'F1', verdict: 'confirmed', rests_on: 'code', reason: 'src/a.ts:1 does it', ...more },
      ],
    }),
    opens,
  )

export const GONE = 'src/old.ts'

/** The request of a change that also deletes \`GONE\`; a binary one shows none of the file's content. */
export const deleting = (binary = false): Partial<PanelRequest> => ({
  diff: [
    DIFF.trimEnd(),
    `diff --git a/${GONE} b/${GONE}`,
    'deleted file mode 100644',
    ...(binary
      ? [`Binary files a/${GONE} and /dev/null differ`]
      : [`--- a/${GONE}`, '+++ /dev/null', '@@ -1,2 +0,0 @@', '-gone 0', '-gone 1']),
    '',
  ].join('\n'),
  changedFiles: [PATH, GONE],
})

/** The request of a change that renames \`GONE\` to another name. */
export const renaming = (): Partial<PanelRequest> => ({
  diff: [
    DIFF.trimEnd(),
    `diff --git a/${GONE} b/src/new.ts`,
    'similarity index 100%',
    `rename from ${GONE}`,
    'rename to src/new.ts',
    '',
  ].join('\n'),
  changedFiles: [PATH, 'src/new.ts'],
})
