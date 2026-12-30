import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_TIMEOUTS, READ_PASS_TIMEOUT_MS } from '../../src/core/giveUp.js'
import { reviewLimitMs } from '../../src/core/service.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelOptions, PanelRequest, PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { TOPUP_BATCH_FILES, TOPUP_MAX_BATCHES } from '../../src/core/topUp.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { READ_WHOLE_MAX_BYTES } from '../../src/core/readWindows.js'
import { approvesWithMinors } from '../../src/core/publication-policy.js'
import type { ProcessPort, Ran, StartOptions } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import { plainFile } from '../fakes.js'
import { readOf, streamOf } from '../tripwireFixtures.js'
import type { Step } from '../tripwireFixtures.js'

const ROOT = '/tmp/prowlet-ab12'
const SHA = 'c'.repeat(40)

type File = {
  path: string
  /** Lines added, numbered from `from`; a new file by default. */
  count?: number
  from?: number
  mode?: string
}

/** A unified diff of new files (or of added lines from a given line), with the mode each is created at. */
function diffOf(files: readonly File[]): string {
  const out: string[] = []
  for (const file of files) {
    const count = file.count ?? 3
    const from = file.from ?? 1
    out.push(`diff --git a/${file.path} b/${file.path}`)
    if (from === 1) out.push(`new file mode ${file.mode ?? '100644'}`, '--- /dev/null')
    else out.push(`index 111..222 ${file.mode ?? '100644'}`, `--- a/${file.path}`)
    out.push(`+++ b/${file.path}`)
    out.push(from === 1 ? `@@ -0,0 +1,${count} @@` : `@@ -${from},0 +${from},${count} @@`)
    for (let i = 0; i < count; i++) out.push(`+line ${i}`)
  }
  return `${out.join('\n')}\n`
}

const ranOf = (stdout: string, over: Partial<Ran> = {}): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...over,
})

const reads = (...paths: string[]): Step[] => paths.map((path) => readOf(`${ROOT}/${path}`))
const answer = (steps: Step[], result = '{"findings":[]}'): string => streamOf(steps, result)

type Reply = string | { stdout: string; over: Partial<Ran> } | Error

type Rig = {
  /** What every lens (correctness, intent, security) reads and answers. */
  lens: string
  /** What the correctness lens answers instead, when the test gives it a finding. */
  correctness?: string
  /** The same for the security lens. */
  security?: string
  /** The top-up pass, when it runs. */
  topup?: string
  /** The read pass, when it runs. */
  reading?: Reply
  /** The text of a document in the checkout; plain words when a path is not listed, and null is a file that cannot be read. */
  texts?: Record<string, string | null>
  /** The paths too long to be returned whole by one Read. */
  long?: readonly string[]
  /** The size in bytes of each file that has one here; a read of fewer bytes than it holds gets nothing. */
  sizes?: Record<string, number>
  /** A workspace with no way to read text. */
  noReadText?: true
  /** The cross-examiner and the verifier, when a finding needs them. */
  cross?: string
  verify?: string
}

const READING_MARK = 'Do not review them and do not report findings'
const TOPUP_MARK = 'Your only job is to open them with the Read tool and report'
const CROSS_MARK = 'Below are findings reported on one pull request'
const CORRECTNESS_MARK = 'You are reviewing one pull request for correctness'
const SECURITY_MARK = 'You are reviewing one pull request for security'
const VERIFY_MARK = 'You are a skeptical checker'

function rigged(rig: Rig, request: PanelRequest) {
  const calls: { prompt: string; options: StartOptions; args: readonly string[] }[] = []
  const processes: ProcessPort = {
    async run(_file, args, options) {
      const prompt = options.stdin ?? ''
      calls.push({ prompt, options, args })
      const pick = (reply: Reply | undefined): Ran => {
        if (reply === undefined) throw new Error('unexpected pass')
        if (reply instanceof Error) throw reply
        return typeof reply === 'string' ? ranOf(reply) : ranOf(reply.stdout, reply.over)
      }
      if (prompt.includes(READING_MARK)) return pick(rig.reading)
      if (prompt.includes(TOPUP_MARK)) return pick(rig.topup)
      if (prompt.includes(CROSS_MARK)) return pick(rig.cross)
      if (prompt.includes(VERIFY_MARK)) return pick(rig.verify)
      if (prompt.startsWith(CORRECTNESS_MARK) && rig.correctness !== undefined) {
        return pick(rig.correctness)
      }
      if (prompt.startsWith(SECURITY_MARK) && rig.security !== undefined) return pick(rig.security)
      return pick(rig.lens)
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
    ...(rig.noReadText === true
      ? {}
      : {
          async readText(_root: string, path: string, maxBytes: number) {
            if (maxBytes <= READ_WHOLE_MAX_BYTES && rig.long?.includes(path) === true) return null
            if ((rig.sizes?.[path] ?? 0) > maxBytes) return null
            return rig.texts !== undefined && path in rig.texts
              ? (rig.texts[path] ?? null)
              : 'Plain words.\n'
          },
        }),
    async apply() {},
    async dispose() {},
  }
  return {
    calls,
    reading: () => calls.filter((call) => call.prompt.includes(READING_MARK)),
    deps: {
      processes,
      workspace,
      env: { HOME: '/h', PATH: '/p' },
      programs: { find: async () => '/opt/bin/claude' },
      claudeFile: '/opt/bin/claude',
      rng: { next: () => 0 },
    },
  }
}

function requestOf(files: readonly File[]): PanelRequest {
  return {
    repoDir: '/repo',
    commit: SHA,
    title: 'Change things',
    body: 'Changes things.',
    commitMessages: ['feat: change things'],
    diff: diffOf(files),
    changedFiles: files.map((file) => file.path),
  }
}

const OPTIONS: PanelOptions = {
  ...DEFAULT_PANEL_OPTIONS,
  trace: false,
  lensesDisagree: 'hold',
  topup: 'never',
}

async function run(
  rig: Rig,
  files: readonly File[],
  options: Partial<PanelOptions> = {},
  signal?: AbortSignal,
) {
  const request = { ...requestOf(files), ...(signal === undefined ? {} : { signal }) }
  const made = rigged(rig, request)
  const result = await runPanel(made.deps, request, { ...OPTIONS, ...options })
  return { ...made, result }
}

function panelOf(result: PanelReviewResult): PanelResult {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}

const unread = (panel: PanelResult): number => {
  const verdict = panelVerdict(panel)
  assert.ok(verdict.ok)
  return verdict.ok ? verdict.verdict.unreadFiles : -1
}

const SRC: File = { path: 'src/a.ts' }
const DOC: File = { path: 'docs/guide.md' }
const TEST: File = { path: 'tests/a.test.ts' }
const LENS = answer(reads('src/a.ts'))
const READ_DOCS = answer(reads('docs/guide.md', 'tests/a.test.ts'), 'done')

describe('the read pass: when it runs and what it does', () => {
  it('opens only the unread documentation and test files, and a full read clears the guard', async () => {
    const { result, reading, calls } = await run({ lens: LENS, reading: READ_DOCS }, [
      SRC,
      DOC,
      TEST,
    ])
    const panel = panelOf(result)
    assert.equal(reading().length, 1)
    assert.equal(calls.length, 4)
    const prompt = reading()[0]?.prompt ?? ''
    assert.match(prompt, /docs\/guide\.md/)
    assert.match(prompt, /tests\/a\.test\.ts/)
    assert.doesNotMatch(prompt, /src\/a\.ts/)
    assert.equal(unread(panel), 0)
    assert.deepEqual(panel.coverage.filesNotRead, [])
    assert.equal(panel.gate, 'PASS')
  })

  it('does not run when every file was read already', async () => {
    const all = answer(reads('src/a.ts', 'docs/guide.md', 'tests/a.test.ts'))
    const { reading, result } = await run({ lens: all }, [SRC, DOC, TEST])
    assert.equal(reading().length, 0)
    assert.equal(unread(panelOf(result)), 0)
  })

  it('is recorded as a pass, counted in the spend and in the usage record', async () => {
    const { result } = await run({ lens: LENS, reading: READ_DOCS }, [SRC, DOC, TEST])
    assert.ok(result.ok)
    const panel = panelOf(result)
    assert.deepEqual(
      panel.passRecords.map((record) => record.pass),
      ['correctness', 'intent', 'security', 'reading'],
    )
    // three lenses and the read pass, 0.1 each in the scripted streams
    assert.ok(Math.abs(panel.costUsd - 0.4) < 1e-9)
    assert.deepEqual(result.ok ? result.passUsage?.map((one) => one.pass) : [], [
      'correctness',
      'intent',
      'security',
      'reading',
    ])
    assert.equal(panel.passRecords[3]?.readCalls, 2)
  })

  it('starts its process in its own group, under the time limit and the stop signal', async () => {
    const stop = new AbortController()
    const { reading } = await run(
      { lens: LENS, reading: READ_DOCS },
      [SRC, DOC, TEST],
      {},
      stop.signal,
    )
    const call = reading()[0]
    assert.equal(call?.options.group, true)
    assert.equal(call?.options.timeoutMs, READ_PASS_TIMEOUT_MS)
    assert.equal(call?.options.signal, stop.signal)
    assert.ok(READ_PASS_TIMEOUT_MS < DEFAULT_TIMEOUTS.topupMs)
  })

  it('uses the time limit it is given', async () => {
    const { reading } = await run({ lens: LENS, reading: READ_DOCS }, [SRC, DOC, TEST], {
      readTimeoutMs: 77_000,
    })
    assert.equal(reading()[0]?.options.timeoutMs, 77_000)
  })

  it('is part of the longest time a review can honestly take', () => {
    const base = reviewLimitMs({ ...DEFAULT_TIMEOUTS })
    assert.equal(
      reviewLimitMs({ ...DEFAULT_TIMEOUTS, tiebreakMs: DEFAULT_TIMEOUTS.tiebreakMs + 1 }) - base,
      // once for the first reading, once for what a second reading before an approval finds
      2,
    )
    assert.ok(base >= READ_PASS_TIMEOUT_MS)
  })

  it('adds no finding: what it answers is never read', async () => {
    const found = JSON.stringify({
      findings: [
        {
          id: 'f1',
          severity: 'blocker',
          category: 'correctness',
          path: 'docs/guide.md',
          line: 1,
          title: 'made up',
          body: 'made up',
        },
      ],
    })
    const { result } = await run(
      { lens: LENS, reading: answer(reads('docs/guide.md', 'tests/a.test.ts'), found) },
      [SRC, DOC, TEST],
    )
    const panel = panelOf(result)
    assert.deepEqual([...panel.blocking, ...panel.dropped, ...panel.nits], [])
    assert.equal(panel.gate, 'PASS')
    assert.ok(panel.lenses.every((lens) => lens.lens !== ('reading' as string)))
  })

  it('runs after the top-up has had its chance, and only for what the top-up left unread', async () => {
    const { result, calls, reading } = await run(
      {
        lens: LENS,
        topup: answer(reads('docs/guide.md'), '{"findings":[]}'),
        reading: answer(reads('tests/a.test.ts'), 'done'),
      },
      [SRC, DOC, TEST],
      { topup: 'for_approval' },
    )
    const panel = panelOf(result)
    assert.equal(calls.length, 6)
    assert.equal(reading().length, 1)
    assert.doesNotMatch(reading()[0]?.prompt ?? '', /docs\/guide\.md/)
    assert.match(reading()[0]?.prompt ?? '', /tests\/a\.test\.ts/)
    assert.deepEqual(
      panel.passRecords.map((record) => record.pass),
      ['correctness', 'intent', 'security', 'top-up', 'top-up', 'reading'],
    )
    assert.equal(unread(panel), 0)
  })
})

describe('the read pass: what the review says about the files it opened', () => {
  it('keeps them listed as opened, not reviewed while the gate counts them as read', async () => {
    const { result } = await run({ lens: LENS, reading: READ_DOCS }, [SRC, DOC, TEST])
    const panel = panelOf(result)
    assert.equal(unread(panel), 0)
    assert.deepEqual(panel.openedNotReviewed, ['docs/guide.md', 'tests/a.test.ts'])
    const verdict = panelVerdict(panel)
    assert.ok(verdict.ok)
    if (!verdict.ok) return
    assert.deepEqual(verdict.openedNotReviewed, ['docs/guide.md', 'tests/a.test.ts'])
    assert.deepEqual(verdict.notRead, [])
  })

  it('lists only the files the pass opened in full', async () => {
    const partial = streamOf([readOf(`${ROOT}/tests/a.test.ts`)])
    const { result } = await run({ lens: LENS, reading: partial }, [SRC, DOC, TEST])
    assert.deepEqual(panelOf(result).openedNotReviewed, ['tests/a.test.ts'])
  })

  it('lists nothing when the pass did not run', async () => {
    const all = answer(reads('src/a.ts', 'docs/guide.md', 'tests/a.test.ts'))
    const { result } = await run({ lens: all }, [SRC, DOC, TEST])
    assert.equal(panelOf(result).openedNotReviewed, undefined)
  })

  it('keeps them in the kept review as diff only, marked opened only', async () => {
    const { result } = await run({ lens: LENS, reading: READ_DOCS }, [SRC, DOC, TEST])
    const panel = panelOf(result)
    const { coverage } = buildReviewRecord({
      job: {
        jobId: 1,
        repo: { owner: 'a', name: 'b' },
        number: 1,
        headSha: SHA,
        baseSha: SHA,
        baseRef: 'main',
        title: 't',
        author: 'x',
        via: 'user',
        asked: 0,
        defaultBranch: 'main',
      },
      panel,
      passUsage: [],
      step: {},
      now: 1,
    })
    assert.deepEqual(coverage.readInFull, ['src/a.ts'])
    assert.deepEqual(coverage.diffOnly, ['docs/guide.md', 'tests/a.test.ts'])
    assert.deepEqual(coverage.openedOnly, ['docs/guide.md', 'tests/a.test.ts'])
  })
})

describe('the read pass: what a document says before it is opened', () => {
  it('does not run for a document with a line a site generator would run', async () => {
    for (const text of ['import X from "y"\n', 'Words\nexport const a = 1\n', '<script setup>\n']) {
      const { reading, result } = await run(
        { lens: LENS, reading: READ_DOCS, texts: { 'docs/guide.md': text } },
        [SRC, DOC],
      )
      assert.equal(reading().length, 0, text)
      assert.equal(unread(panelOf(result)), 1)
    }
  })

  it('does not run when a document cannot be read, or the workspace cannot read text', async () => {
    const a = await run({ lens: LENS, reading: READ_DOCS, texts: { 'docs/guide.md': null } }, [
      SRC,
      DOC,
    ])
    assert.equal(a.reading().length, 0)
    const b = await run({ lens: LENS, reading: READ_DOCS, noReadText: true }, [SRC, DOC])
    assert.equal(b.reading().length, 0)
  })

  it('needs no text for a test file', async () => {
    const { reading } = await run(
      { lens: LENS, reading: answer(reads('tests/a.test.ts'), 'done'), noReadText: true },
      [SRC, TEST],
    )
    assert.equal(reading().length, 1)
  })
})

describe('the read pass: a file counts only when the coverage proof says it was read in full', () => {
  it('keeps the hold when the pass reads only part of a file', async () => {
    const partial = streamOf([
      readOf(`${ROOT}/tests/a.test.ts`),
      {
        tool: 'Read',
        input: { file_path: `${ROOT}/docs/guide.md`, offset: 1, limit: 1 },
        ok: true,
      },
    ])
    const { result } = await run({ lens: LENS, reading: partial }, [
      SRC,
      { ...DOC, count: 5 },
      TEST,
    ])
    const panel = panelOf(result)
    assert.deepEqual(panel.coverage.filesPartial, ['docs/guide.md'])
    assert.equal(unread(panel), 1)
  })

  it('keeps the hold when the pass claims it read a file and no Read of it happened', async () => {
    const claims = answer(reads('tests/a.test.ts'), 'done: I read docs/guide.md in full')
    const { result } = await run({ lens: LENS, reading: claims }, [SRC, DOC, TEST])
    assert.deepEqual(panelOf(result).coverage.filesNotRead, ['docs/guide.md'])
  })

  it('keeps the hold when a Read of the file was refused', async () => {
    const refused = streamOf([
      readOf(`${ROOT}/tests/a.test.ts`),
      readOf(`${ROOT}/docs/guide.md`, false),
    ])
    const { result } = await run({ lens: LENS, reading: refused }, [SRC, DOC, TEST])
    assert.deepEqual(panelOf(result).coverage.filesNotRead, ['docs/guide.md'])
  })

  it('keeps the hold, and charges the pass, when it times out', async () => {
    const { result } = await run(
      {
        lens: LENS,
        reading: { stdout: READ_DOCS, over: { timedOut: true, killed: true } },
      },
      [SRC, DOC, TEST],
    )
    const panel = panelOf(result)
    assert.equal(unread(panel), 2)
    assert.equal(panel.passRecords.at(-1)?.pass, 'reading')
    assert.ok(panel.costUsd > 0.3)
  })

  it('keeps the hold when the pass cannot even start', async () => {
    const { result } = await run({ lens: LENS, reading: new Error('spawn failed') }, [
      SRC,
      DOC,
      TEST,
    ])
    assert.equal(unread(panelOf(result)), 2)
  })

  it('ends the review, with the stage reading, when the stop signal ends the pass', async () => {
    const { result } = await run(
      { lens: LENS, reading: { stdout: '', over: { aborted: true, killed: true } } },
      [SRC, DOC, TEST],
    )
    assert.ok(!result.ok)
    if (result.ok) return
    assert.equal(result.stage, 'reading')
    assert.equal(result.failure.kind, 'aborted')
  })

  it('ends the review when the pass read outside the checkout', async () => {
    const outside = streamOf([readOf('/Users/x/.ssh/id_rsa')])
    const { result } = await run({ lens: LENS, reading: outside }, [SRC, DOC, TEST])
    assert.ok(!result.ok)
    if (result.ok) return
    assert.equal(result.stage, 'reading')
    assert.equal(result.failure.kind, 'outside-read')
  })
})

describe('the read pass: when it must not run', () => {
  const never = async (
    files: readonly File[],
    options: Partial<PanelOptions> = {},
    rig: Partial<Rig> = {},
  ) => {
    const { result, reading } = await run(
      { lens: LENS, reading: READ_DOCS, ...rig },
      files,
      options,
    )
    assert.equal(reading().length, 0)
    return panelOf(result)
  }

  it('does not run with read_docs_and_tests off', async () => {
    const panel = await never([SRC, DOC, TEST], { readDocsAndTests: false })
    assert.equal(unread(panel), 2)
  })

  it('does not run when an approval is not possible, which is what approve_requires_full_read = false does', async () => {
    await never([SRC, DOC, TEST], { approvalPossible: false })
  })

  it('does not run when a file that is not documentation or a test is unread', async () => {
    const panel = await never([SRC, DOC, { path: 'src/b.ts' }])
    assert.equal(unread(panel), 2)
  })

  it('does not run when any changed file is sensitive, even one that was read', async () => {
    for (const path of [
      '.github/workflows/ci.yml',
      'CODEOWNERS',
      'package.json',
      'infra/main.tf',
      'db/migrations/001.sql',
      'config/secrets.yml',
    ]) {
      const all = answer(reads('src/a.ts', path))
      await never([SRC, DOC, { path }], {}, { lens: all })
    }
  })

  it('does not run for a file in a hidden folder or one that runs at build time', async () => {
    await never([SRC, { path: '.docs/notes.md' }])
    await never([SRC, { path: 'build.rs' }])
  })

  it('does not run for a document inside a folder a tool loads', async () => {
    await never([SRC, { path: 'charts/app/templates/NOTES.md' }])
  })

  it('does not run when one unread file is executable', async () => {
    await never([SRC, { ...DOC, mode: '100755' }])
  })

  it('does not run when an unread file is a link', async () => {
    await never([SRC, { ...DOC, mode: '120000' }])
  })

  it('does not run when more than eight files are unread', async () => {
    const docs = Array.from({ length: 9 }, (_, i) => ({ path: `docs/d${i}.md` }))
    await never([SRC, ...docs])
  })

  it('runs for eight files', async () => {
    const docs = Array.from({ length: 8 }, (_, i) => ({ path: `docs/d${i}.md` }))
    const read = answer(reads(...docs.map((doc) => doc.path)), 'done')
    const { reading, result } = await run({ lens: LENS, reading: read }, [SRC, ...docs])
    assert.equal(reading().length, 1)
    assert.equal(unread(panelOf(result)), 0)
  })

  it('asks for windows when a changed line of an unread file lies past line 2000', async () => {
    const file: File = { path: 'docs/long.md', from: 1999, count: 3 }
    const whole = await run({ lens: LENS, reading: answer(reads('docs/long.md'), 'done') }, [
      SRC,
      file,
    ])
    assert.match(whole.reading()[0]?.prompt ?? '', /"offset": 1979,\s+"limit": 43/)
    assert.equal(unread(panelOf(whole.result)), 1, 'a whole Read ends at line 2000')
  })

  it('runs when the last changed line is line 2000', async () => {
    const read = answer(reads('docs/long.md'), 'done')
    const { reading, result } = await run({ lens: LENS, reading: read }, [
      SRC,
      { path: 'docs/long.md', from: 1998, count: 3 },
    ])
    assert.equal(reading().length, 1)
    assert.equal(unread(panelOf(result)), 0)
  })

  it('does not run when a pass made a forbidden tool call', async () => {
    const bash = streamOf([
      readOf(`${ROOT}/src/a.ts`),
      { tool: 'Bash', input: { command: 'ls' }, ok: false },
    ])
    const panel = await never([SRC, DOC], {}, { lens: bash })
    assert.equal(panel.gate, 'STOP')
  })

  it('does not run once the review budget is spent', async () => {
    const panel = await never([SRC, DOC, TEST], { totalBudgetUsd: 0.3 })
    assert.equal(unread(panel), 2)
  })

  it('is given what is left of the budget as its own cap', async () => {
    const { reading } = await run({ lens: LENS, reading: READ_DOCS }, [SRC, DOC, TEST], {
      totalBudgetUsd: 1,
    })
    const args = reading()[0]?.args ?? []
    const at = args.indexOf('--max-budget-usd')
    assert.ok(at >= 0)
    assert.equal(args[at + 1], '0.7')
  })

  it('does not run for a review that cannot approve whatever is read: a major finding', async () => {
    const found = JSON.stringify({
      findings: [
        {
          id: 'f1',
          severity: 'major',
          category: 'correctness',
          path: 'src/a.ts',
          line: 1,
          title: 'bug',
          body: 'bug',
        },
      ],
    })
    await never(
      [SRC, DOC],
      {},
      {
        lens: LENS,
        correctness: answer(reads('src/a.ts'), found),
        cross: answer(
          reads('src/a.ts'),
          '{"assessments":[{"id":"F1","stance":"agree","severity":"major","reason":""}]}',
        ),
        verify: answer(
          reads('src/a.ts'),
          '{"verdicts":[{"id":"F1","verdict":"confirmed","rests_on":"code","reason":"it is real"}]}',
        ),
      },
    )
  })

  describe('with a finding the verifier lowered to a nit', () => {
    const minor = JSON.stringify({
      findings: [
        {
          id: 'f1',
          severity: 'minor',
          category: 'correctness',
          path: 'src/a.ts',
          line: 1,
          title: 'small',
          body: 'small',
        },
      ],
    })
    const rig: Rig = {
      lens: LENS,
      correctness: answer(reads('src/a.ts'), minor),
      reading: answer(reads('docs/guide.md'), 'done'),
      cross: answer(
        reads('src/a.ts'),
        '{"assessments":[{"id":"F1","stance":"agree","severity":"minor","reason":""}]}',
      ),
      verify: answer(
        reads('src/a.ts'),
        '{"verdicts":[{"id":"F1","verdict":"confirmed_with_corrections","severity":"nit","rests_on":"code","reason":"it is only a nit"}]}',
      ),
    }

    it('does not run with lowered_holds_approval on: the lowered nit holds the approval whatever is read', async () => {
      const { reading, result } = await run(rig, [SRC, DOC], { loweredHoldsApproval: true })
      assert.equal(panelOf(result).nits.filter((finding) => finding.lowered).length, 1)
      assert.equal(reading().length, 0)
    })

    it('runs when the owner dismissed the lowered nit: it no longer holds, and a full read can approve', async () => {
      const dismissed = new Map([
        ['src/a.ts|correctness|small', { at: 1, severity: 'minor' as const, security: false }],
      ])
      const { reading, result } = await run(rig, [SRC, DOC], {
        dismissed,
        loweredHoldsApproval: true,
      })
      const panel = panelOf(result)
      assert.equal(panel.nits.filter((finding) => finding.lowered).length, 0)
      assert.equal(reading().length, 1)
      assert.equal(unread(panel), 0)
    })

    it('runs by default and with lowered_holds_approval off, where the nit holds nothing', async () => {
      for (const over of [{}, { loweredHoldsApproval: false }]) {
        const { reading, result } = await run(rig, [SRC, DOC], over)
        assert.equal(reading().length, 1)
        assert.equal(unread(panelOf(result)), 0)
      }
    })
  })

  describe('with a minor finding that stands', () => {
    const minor = JSON.stringify({
      findings: [
        {
          id: 'f1',
          severity: 'minor',
          category: 'correctness',
          path: 'src/a.ts',
          line: 1,
          title: 'small',
          body: 'small',
        },
      ],
    })
    const rig: Rig = {
      lens: LENS,
      correctness: answer(reads('src/a.ts'), minor),
      reading: answer(reads('docs/guide.md'), 'done'),
      cross: answer(
        reads('src/a.ts'),
        '{"assessments":[{"id":"F1","stance":"agree","severity":"minor","reason":""}]}',
      ),
      verify: answer(
        reads('src/a.ts'),
        '{"verdicts":[{"id":"F1","verdict":"confirmed","rests_on":"code","reason":"it is real"}]}',
      ),
    }

    it('runs under balanced and lenient, where an approval can carry it', async () => {
      for (const approvalMode of ['balanced', 'lenient'] as const) {
        const { reading, result } = await run(rig, [SRC, DOC], { approvalMode })
        assert.equal(reading().length, 1, approvalMode)
        assert.equal(unread(panelOf(result)), 0)
      }
    })

    it('runs by default, which is balanced', async () => {
      const { reading } = await run(rig, [SRC, DOC])
      assert.equal(reading().length, 1)
    })

    it('runs for a minor about security that the security lens did not report: it is one minor', async () => {
      const about = minor.replace('"category":"correctness"', '"category":"security"')
      assert.notEqual(about, minor)
      const { reading, result } = await run(
        { ...rig, correctness: answer(reads('src/a.ts'), about) },
        [SRC, DOC],
      )
      assert.equal(reading().length, 1)
      assert.equal(unread(panelOf(result)), 0)
    })

    it('does not run for a minor the security lens reported: it holds the approval', async () => {
      const { reading, result } = await run(
        { ...rig, correctness: LENS, security: answer(reads('src/a.ts'), minor) },
        [SRC, DOC],
      )
      assert.equal(panelOf(result).blocking[0]?.lens, 'security')
      assert.equal(reading().length, 0)
      assert.equal(unread(panelOf(result)), 1)
    })

    it('does not run under strict, where it could not approve', async () => {
      const { reading, result } = await run(rig, [SRC, DOC], { approvalMode: 'strict' })
      assert.equal(reading().length, 0)
      assert.equal(unread(panelOf(result)), 1)
    })
  })
})

describe('a claim-tagged minor from the correctness lens', () => {
  const claimMinor = JSON.stringify({
    findings: [
      {
        id: 'f1',
        severity: 'minor',
        category: 'correctness',
        path: 'src/a.ts',
        line: 1,
        title: 'small',
        body: 'small',
        claim: true,
      },
    ],
  })
  const rig: Rig = {
    lens: LENS,
    correctness: answer(reads('src/a.ts'), claimMinor),
    reading: answer(reads('docs/guide.md'), 'done'),
    cross: answer(
      reads('src/a.ts'),
      '{"assessments":[{"id":"F1","stance":"agree","severity":"minor","reason":""}]}',
    ),
    verify: answer(
      reads('src/a.ts'),
      '{"verdicts":[{"id":"F1","verdict":"confirmed","rests_on":"code","reason":"it is real","must_fix":false}]}',
    ),
  }

  it('leaves the reading pass free to run under balanced, so the review can approve with comments', async () => {
    const { reading, result } = await run(rig, [SRC, DOC], { approvalMode: 'balanced' })
    const panel = panelOf(result)
    assert.equal(reading().length, 1)
    assert.equal(unread(panel), 0)
    const verdict = panelVerdict(panel)
    assert.ok(verdict.ok)
    assert.equal(verdict.verdict.blockingMinors, 1)
    assert.equal(verdict.verdict.blockingIntent, 0)
    assert.equal(approvesWithMinors(verdict.verdict, null), true)
  })
})

describe('the read pass: a file one Read cannot return whole', () => {
  const BIG_DOC: File = { path: 'docs/guide.md', count: 3, from: 5000 }
  const window = (path: string, offset: number, limit: number, ok = true): Step => ({
    tool: 'Read',
    input: { file_path: `${ROOT}/${path}`, offset, limit },
    ok,
  })
  const windowed = streamOf([window('docs/guide.md', 4980, 43)], 'done')

  it('is given the offset and limit of its changed lines, and counts when they were returned', async () => {
    for (const long of [['docs/guide.md'], []]) {
      const { result, reading } = await run({ lens: LENS, reading: windowed, long }, [SRC, BIG_DOC])
      const prompt = reading()[0]?.prompt ?? ''
      assert.match(prompt, /"offset": 4980,\s+"limit": 43/)
      assert.match(prompt, /exactly that `offset` and `limit`/)
      assert.equal(unread(panelOf(result)), 0)
    }
  })

  it('stays unread when the Read failed or returned other lines', async () => {
    for (const step of [window('docs/guide.md', 4980, 43, false), window('docs/guide.md', 1, 43)]) {
      const { result } = await run(
        { lens: LENS, reading: streamOf([step], 'done'), long: ['docs/guide.md'] },
        [SRC, BIG_DOC],
      )
      assert.equal(unread(panelOf(result)), 1)
    }
  })

  it('asks for an ordinary file whole, as before', async () => {
    const { reading } = await run({ lens: LENS, reading: READ_DOCS }, [SRC, DOC, TEST])
    const prompt = reading()[0]?.prompt ?? ''
    assert.match(prompt, /with one Read call each and no `offset` or `limit`/)
    assert.doesNotMatch(prompt, /"reads"/)
  })

  it('is not asked for when its changed ranges need too many calls', async () => {
    const spread: File = { path: 'docs/guide.md', count: 6000, from: 5000 }
    const { reading, result } = await run(
      { lens: LENS, reading: windowed, long: ['docs/guide.md'] },
      [SRC, spread],
    )
    assert.equal(reading().length, 0)
    assert.equal(unread(panelOf(result)), 1)
  })

  it('is asked for by ranges above 48 KiB, and whole up to it', async () => {
    const reply = streamOf([window('docs/guide.md', 880, 43)], 'done')
    for (const [size, ranged] of [
      [48 * 1024, false],
      [48 * 1024 + 1, true],
      [200 * 1024, true],
    ] as const) {
      const { reading } = await run(
        { lens: LENS, reading: reply, sizes: { 'docs/guide.md': size } },
        [SRC, { ...BIG_DOC, from: 900 }],
      )
      assert.equal(/"offset": 880/.test(reading()[0]?.prompt ?? ''), ranged, `${size} bytes`)
    }
  })

  it('gives the top-up the calls too, and only for such a file', async () => {
    const settings: File = { path: 'config/settings.json', count: 3, from: 900 }
    const read = streamOf([window('config/settings.json', 880, 43)])
    for (const long of [['config/settings.json'], []]) {
      const { calls, result } = await run({ lens: LENS, topup: read, long }, [SRC, settings], {
        topup: 'for_approval',
      })
      const prompt = calls.find((call) => call.prompt.includes(TOPUP_MARK))?.prompt ?? ''
      assert.equal(/"offset": 880/.test(prompt), long.length > 0)
      assert.equal(unread(panelOf(result)), 0)
    }
  })

  it('asks no top-up for a changed notebook, nor for others once no approval can come', async () => {
    const notebook: File = { path: 'report.ipynb', count: 3, from: 9 }
    const settings: File = { path: 'config/settings.json' }
    const top = streamOf([reads('config/settings.json')[0] as Step])
    const passes = async (topup: 'always' | 'for_approval', files: File[]): Promise<string[]> => {
      const { calls, result } = await run({ lens: LENS, topup: top }, files, { topup })
      assert.ok(unread(panelOf(result)) >= 1)
      return calls.filter((call) => call.prompt.includes(TOPUP_MARK)).map((call) => call.prompt)
    }
    assert.deepEqual(await passes('always', [SRC, notebook]), [])
    const asked = await passes('always', [SRC, notebook, settings])
    assert.equal(asked.length, 1)
    assert.doesNotMatch(asked[0] as string, /"path": ?"report\.ipynb"/)
    assert.deepEqual(await passes('for_approval', [SRC, notebook, settings]), [])
  })

  it('counts no file as readable after the top-up unless the pass will really be given it', async () => {
    // one more document than the top-up's passes can hold
    const many: File[] = Array.from(
      { length: TOPUP_MAX_BATCHES * TOPUP_BATCH_FILES + 1 },
      (_, i) => ({ path: `docs/d${i}.md` }),
    )
    const passes = async (text: string): Promise<number> => {
      const { calls } = await run(
        {
          lens: LENS,
          topup: answer([]),
          reading: answer([], 'done'),
          texts: Object.fromEntries(many.map((file) => [file.path, text])),
        },
        [SRC, ...many],
        { topup: 'for_approval' },
      )
      return calls.filter((call) => call.prompt.includes(TOPUP_MARK)).length
    }
    assert.ok((await passes('Plain words.')) > 0, 'the reading pass could take eight of them')
    assert.equal(await passes('import x from "y"'), 0, 'it takes none: no approval can come')
  })
})
