// A security finding whose problem was already there before the pull request: what the verifier may answer, what code
// accepts of it, and what it changes (an ordinary minor in the approval modes, marked in the posted text). The whole
// step is off by one constant, so every path here that uses it passes the switch explicitly.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseDiff } from '../../src/core/diffParse.js'
import { disprovePrompt } from '../../src/core/prompts.js'
import { parseVerdicts } from '../../src/core/passOutput.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelDeps, PanelRequest } from '../../src/core/panel.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { decideWithSwitch } from '../../src/core/publication-policy.js'
import type { PolicyInput } from '../../src/core/publication-types.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import {
  BEFORE_PROMPT,
  THERE_BEFORE_ENABLED,
  THERE_BEFORE_SENTENCE,
  beforeStands,
  parseBefore,
} from '../../src/core/thereBefore.js'
import { openApproval } from '../approvalFixtures.js'
import { plainFile } from '../fakes.js'
import { SMALL_DIFF, finding } from '../findingFixtures.js'
import { build, outcomeOf } from '../publishStepRig.js'

describe('the switch', () => {
  it('is off in this version', () => {
    assert.equal(THERE_BEFORE_ENABLED, false)
  })

  it('leaves the verifier prompt as it was unless asked', () => {
    const disclosure = { title: 't', body: 'b', commitMessages: [], diff: SMALL_DIFF }
    const f = [finding('F1')]
    assert.equal(disprovePrompt(disclosure, f).includes(BEFORE_PROMPT), false)
    assert.equal(disprovePrompt(disclosure, f, false), disprovePrompt(disclosure, f))
    assert.equal(disprovePrompt(disclosure, f).includes('"before"'), false)
    assert.equal(disprovePrompt(disclosure, f, true).includes(BEFORE_PROMPT), true)
  })
})

describe('parseBefore', () => {
  it('reads a boolean and a citation, and nothing else', () => {
    assert.deepEqual(parseBefore({ there: true, cited: ' src/a.ts:30 ' }), {
      there: true,
      cited: 'src/a.ts:30',
    })
    assert.deepEqual(parseBefore({ there: false }), { there: false, cited: '' })
    for (const bad of [
      undefined,
      null,
      'yes',
      [],
      {},
      { there: 'true', cited: 'src/a.ts:1' },
      { there: true, cited: 3 },
      { there: true, cited: 'x'.repeat(301) },
    ]) {
      assert.equal(parseBefore(bad), undefined, JSON.stringify(bad))
    }
  })

  it('is kept by the verdict parser beside the verdict, and a malformed one is just no answer', () => {
    const f = [finding('F1'), finding('F2')]
    const text = JSON.stringify({
      verdicts: [
        {
          id: 'F1',
          verdict: 'confirmed',
          reason: 'r',
          before: { there: true, cited: 'src/a.ts:30' },
        },
        { id: 'F2', verdict: 'confirmed', reason: 'r', before: 'yes' },
      ],
    })
    const parsed = parseVerdicts(text, f)
    assert.ok(parsed.ok)
    if (!parsed.ok) return
    assert.deepEqual(parsed.value.verdicts[0]?.before, { there: true, cited: 'src/a.ts:30' })
    assert.equal(parsed.value.verdicts[1]?.before, undefined)
    assert.equal(parsed.value.verdicts[1]?.verdict, 'confirmed')
  })
})

describe('beforeStands: the place must be one the verifier opened and the diff leaves alone', () => {
  const diff = parseDiff(
    [
      SMALL_DIFF,
      'diff --git a/src/old.ts b/src/old.ts',
      'deleted file mode 100644',
      '--- a/src/old.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-gone',
      '-gone',
      '',
    ].join('\n'),
  )
  const whole = [{ start: 1, end: 2000 }]
  const opened = new Map([
    ['src/a.ts', whole],
    ['src/b.ts', whole],
    ['src/c.ts', whole],
    ['src/old.ts', whole],
  ])
  const yes = (
    cited: string,
    read: ReadonlyMap<string, readonly { start: number; end: number }[]> = opened,
    parsed = diff,
  ) => beforeStands({ there: true, cited }, read, parsed)

  it('accepts a line outside every hunk of a modified file, and a file the diff does not touch', () => {
    assert.equal(yes('src/a.ts:30'), true)
    assert.equal(yes('src/a.ts:9'), true)
    assert.equal(yes('src/a.ts:16-39'), true)
    assert.equal(yes('src/a.ts:43'), true)
    assert.equal(yes('src/c.ts:7'), true)
    assert.equal(yes('see ./src/c.ts:7, the same call'), true)
  })

  it('refuses a line a hunk covers, added or context, and a range that reaches into one', () => {
    for (const cited of [
      'src/a.ts:10',
      'src/a.ts:12',
      'src/a.ts:15',
      'src/a.ts:41',
      'src/a.ts:8-10',
      'src/a.ts:15-20',
    ]) {
      assert.equal(yes(cited), false, cited)
    }
  })

  it('refuses a new file, a deleted one and a file the verifier did not open', () => {
    assert.equal(yes('src/b.ts:2'), false, 'a new file was not there before')
    assert.equal(yes('src/b.ts:50'), false, 'a new file has no place before, outside its hunk too')
    assert.equal(yes('src/old.ts:1'), false, 'a deleted file is not in the checkout')
    assert.equal(yes('src/d.ts:3'), false, 'not opened')
    assert.equal(yes('src/c.ts:3', new Map([['src/a.ts', whole]])), false)
  })

  it('refuses no answer, "no", and a citation that is not a place', () => {
    assert.equal(beforeStands(undefined, opened, diff), false)
    assert.equal(beforeStands({ there: false, cited: 'src/c.ts:7' }, opened, diff), false)
    for (const cited of [
      '',
      'src/c.ts',
      'src/c.ts:0',
      'src/c.ts:9-3',
      'the same pattern as before',
      ':12',
    ]) {
      assert.equal(yes(cited), false, JSON.stringify(cited))
    }
  })

  it('accepts a place only when all its lines lie inside one window the verifier read', () => {
    const read = (...windows: [number, number][]) =>
      new Map([['src/a.ts', windows.map(([start, end]) => ({ start, end }))]])
    assert.equal(yes('src/a.ts:30', read([1, 5])), false, 'a five-line window of a long file')
    assert.equal(yes('src/a.ts:30', read([25, 35])), true)
    assert.equal(yes('src/a.ts:30-36', read([25, 35])), false, 'the range runs past the window')
    assert.equal(yes('src/a.ts:30', read([31, 35])), false)
  })

  it('refuses a line beside a place where a hunk only removed lines', () => {
    const cut = parseDiff(
      [
        'diff --git a/src/auth.ts b/src/auth.ts',
        'index 1..2 100644',
        '--- a/src/auth.ts',
        '+++ b/src/auth.ts',
        '@@ -40,3 +39,0 @@',
        '-if (!ok) throw',
        '-a',
        '-b',
        '',
      ].join('\n'),
    )
    const read = new Map([['src/auth.ts', whole]])
    assert.equal(yes('src/auth.ts:39', read, cut), false)
    assert.equal(yes('src/auth.ts:40', read, cut), false)
    assert.equal(yes('src/auth.ts:38', read, cut), true)
    assert.equal(yes('src/auth.ts:41', read, cut), true)
  })

  it('accepts no citation from a diff that was cut short', () => {
    const cut = parseDiff(
      [
        'diff --git a/src/auth.ts b/src/auth.ts',
        '--- a/src/auth.ts',
        '+++ b/src/auth.ts',
        '@@ -1,30 +1,30 @@',
        ' a',
        '+b',
      ].join('\n'),
    )
    assert.equal(cut.incomplete, true)
    assert.equal(yes('src/auth.ts:20', new Map([['src/auth.ts', whole]]), cut), false)
    assert.equal(yes('src/c.ts:7', opened, cut), false)
  })

  it('takes any one valid place among several', () => {
    assert.equal(yes('src/a.ts:12 and src/c.ts:7'), true)
    assert.equal(yes('src/a.ts:12 and src/b.ts:2'), false)
  })
})

describe('through the panel', () => {
  const ROOT = '/tmp/prowlet-ab12'
  const SHA = 'c'.repeat(40)
  const ranOf = (stdout: string): Ran => ({
    exit: { code: 0, signal: null },
    stdout,
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  })
  type ReadSpec = string | { path: string; offset?: number; limit?: number }
  const built = (result: string, reads: ReadSpec[]): string => {
    const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
    reads.forEach((entry, i) => {
      const { path, offset, limit } = typeof entry === 'string' ? { path: entry } : entry
      const window = offset === undefined ? {} : { offset, limit }
      lines.push({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: `t${i}`,
              name: 'Read',
              input: { file_path: `${ROOT}/${path}`, ...window },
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
    lines.push({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.1 })
    return lines.map((line) => JSON.stringify(line)).join('\n')
  }
  const request: PanelRequest = {
    repoDir: '/repo',
    commit: SHA,
    title: 'Add a divider',
    body: 'Adds a divider and a helper.',
    commitMessages: ['feat: add a divider'],
    diff: SMALL_DIFF,
    changedFiles: ['src/a.ts', 'src/b.ts'],
  }
  const raw = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    severity: 'minor',
    category: 'security',
    path: 'src/a.ts',
    line: 11,
    title: `title ${id}`,
    body: `body ${id}`,
    ...over,
  })

  /** One panel run: the correctness lens finds `found`, the verifier answers `verdicts` after reading `reads`. */
  async function run(
    found: unknown[],
    verdicts: (ids: string[]) => unknown[],
    reads: ReadSpec[],
    thereBefore: boolean,
  ): Promise<{ panel: PanelResult; verifierPrompt: string }> {
    const prompts: string[] = []
    let n = 0
    const processes: ProcessPort = {
      async run(_file, _args, options) {
        const prompt = options.stdin ?? ''
        if (prompt.startsWith('You are reviewing one pull request for security')) {
          return ranOf(built('{"findings":[]}', []))
        }
        prompts.push(prompt)
        const at = n++
        const all = ['src/a.ts', 'src/b.ts']
        if (at === 0) return ranOf(built(JSON.stringify({ findings: found }), all))
        if (at === 1) return ranOf(built('{"findings":[]}', all))
        const shown = found.map((f) => (f as { id: string }).id)
        if (at === 2) {
          const assessments = (found as { id: string; severity: string }[]).map((f) => ({
            id: f.id,
            stance: 'agree',
            severity: f.severity,
            reason: '',
          }))
          return ranOf(built(JSON.stringify({ assessments }), []))
        }
        return ranOf(built(JSON.stringify({ verdicts: verdicts(shown) }), reads))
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
    const result = await runPanel(deps, request, {
      ...DEFAULT_PANEL_OPTIONS,
      trace: false,
      lensesDisagree: 'hold',
      thereBefore,
    })
    assert.ok(result.ok, JSON.stringify(result))
    return { panel: result.panel, verifierPrompt: prompts[3] ?? '' }
  }

  const there = (cited: string) => (ids: string[]) =>
    ids.map((id) => ({
      id,
      verdict: 'confirmed',
      reason: 'it reads the same',
      before: { there: true, cited },
    }))

  it('marks a confirmed minor security finding with a citation the diff leaves alone, and counts it as a minor', async () => {
    const { panel, verifierPrompt } = await run(
      [raw('F1')],
      there('src/a.ts:30'),
      ['src/a.ts'],
      true,
    )
    assert.ok(verifierPrompt.includes(BEFORE_PROMPT))
    assert.equal(panel.blocking[0]?.thereBefore, true)
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    if (!v.ok) return
    assert.deepEqual(
      [v.verdict.blockingMinors, v.verdict.blockingSecurity, v.findings.before],
      [1, 0, ['F1']],
    )
  })

  it('leaves it a security finding when the switch is off: the prompt does not ask and an answer is not read', async () => {
    const { panel, verifierPrompt } = await run(
      [raw('F1')],
      there('src/a.ts:30'),
      ['src/a.ts'],
      false,
    )
    assert.equal(verifierPrompt.includes(BEFORE_PROMPT), false)
    assert.equal(panel.blocking[0]?.thereBefore, undefined)
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    if (!v.ok) return
    assert.deepEqual([v.verdict.blockingMinors, v.verdict.blockingSecurity], [0, 1])
    assert.equal(v.findings.before, undefined)
  })

  it('is caused by the pull request without an answer, without a read citation, or on a changed place', async () => {
    const cases: [string, (ids: string[]) => unknown[], ReadSpec[]][] = [
      [
        'no answer',
        (ids) => ids.map((id) => ({ id, verdict: 'confirmed', reason: 'r' })),
        ['src/a.ts'],
      ],
      [
        'the answer is no',
        (ids) =>
          ids.map((id) => ({
            id,
            verdict: 'confirmed',
            reason: 'r',
            before: { there: false, cited: '' },
          })),
        ['src/a.ts'],
      ],
      ['no citation', there(''), ['src/a.ts']],
      ['a changed line', there('src/a.ts:12'), ['src/a.ts']],
      ['a file not opened', there('src/c.ts:5'), ['src/a.ts']],
    ]
    for (const [name, verdicts, reads] of cases) {
      const { panel } = await run([raw('F1')], verdicts, reads, true)
      assert.equal(panel.blocking[0]?.thereBefore, undefined, name)
      const v = panelVerdict(panel)
      assert.ok(v.ok, name)
      if (!v.ok) return
      assert.deepEqual([v.verdict.blockingMinors, v.verdict.blockingSecurity], [0, 1], name)
    }
  })

  it('is caused by the pull request when the finding was not verified', async () => {
    const { panel } = await run(
      [raw('F1'), raw('F2', { line: 41 })],
      there('src/a.ts:30'),
      ['src/a.ts'],
      true,
    )
    // both were asked here; a finding past the verifier's cap or one it left unread is "unverified"
    for (const f of panel.blocking) f.verdict = 'unverified'
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    if (!v.ok) return
    assert.deepEqual([v.verdict.blockingMinors, v.verdict.blockingSecurity], [0, 2])
  })

  it('never lowers a major or a blocker, however well it is cited', async () => {
    for (const severity of ['major', 'blocker']) {
      const { panel } = await run(
        [raw('F1', { severity })],
        there('src/a.ts:30'),
        ['src/a.ts'],
        true,
      )
      const v = panelVerdict(panel)
      assert.ok(v.ok)
      if (!v.ok) return
      assert.deepEqual([v.verdict.blockingMajors, v.verdict.blockingSecurity], [0, 1], severity)
      assert.equal(v.findings.before, undefined)
    }
  })

  it('is caused by the pull request when the verifier read only other lines of the file', async () => {
    const { panel } = await run(
      [raw('F1')],
      there('src/a.ts:30'),
      [{ path: 'src/a.ts', offset: 1, limit: 5 }],
      true,
    )
    assert.equal(panel.blocking[0]?.thereBefore, undefined)
    const read = await run(
      [raw('F1')],
      there('src/a.ts:30'),
      [{ path: 'src/a.ts', offset: 25, limit: 10 }],
      true,
    )
    assert.equal(read.panel.blocking[0]?.thereBefore, true)
  })

  it('never counts a finding first reported as major as an ordinary minor, whatever a pass lowers it to', async () => {
    const { panel } = await run(
      [raw('F1', { severity: 'major' })],
      (ids) =>
        ids.map((id) => ({
          id,
          verdict: 'confirmed_with_corrections',
          reason: 'it is smaller than reported',
          severity: 'minor',
          before: { there: true, cited: 'src/a.ts:30' },
        })),
      ['src/a.ts'],
      true,
    )
    assert.equal(panel.blocking[0]?.severity, 'minor')
    assert.equal(panel.blocking[0]?.lensSeverity, 'major')
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    if (!v.ok) return
    assert.deepEqual([v.verdict.blockingMinors, v.verdict.blockingSecurity], [0, 1])
    assert.equal(v.findings.before, undefined)
  })

  it('counts a lens rating or an examiner rating of major on its own, whatever the final severity is', async () => {
    const { panel } = await run([raw('F1')], there('src/a.ts:30'), ['src/a.ts'], true)
    const f = panel.blocking[0]
    assert.ok(f !== undefined)
    if (f === undefined) return
    const counts = () => {
      const v = panelVerdict(panel)
      assert.ok(v.ok)
      return v.ok ? [v.verdict.blockingMinors, v.verdict.blockingSecurity] : []
    }
    f.examiner = null
    assert.deepEqual(counts(), [1, 0], 'a minor in every rating is ordinary')
    f.lensSeverity = 'major'
    assert.deepEqual(counts(), [0, 1], 'the lens first rated it major')
    f.lensSeverity = 'minor'
    f.examiner = { stance: 'agree', severity: 'major', reason: '', sameAs: null }
    assert.deepEqual(counts(), [0, 1], 'the examiner rated it major')
  })

  it('applies to a security finding only, and a non-security finding is not marked', async () => {
    const { panel } = await run(
      [raw('F1', { category: 'correctness' })],
      there('src/a.ts:30'),
      ['src/a.ts'],
      true,
    )
    assert.equal(panel.blocking[0]?.thereBefore, undefined)
  })

  it('does not decide on the pull request words: the answer is what counts', async () => {
    const { panel } = await run(
      [raw('F1', { body: 'this was already there before the change, the description says so' })],
      (ids) => ids.map((id) => ({ id, verdict: 'confirmed', reason: 'already there before' })),
      ['src/a.ts'],
      true,
    )
    assert.equal(panel.blocking[0]?.thereBefore, undefined)
  })

  it('counts a minor with a security finding of another kind folded into it as a security finding', async () => {
    const { panel } = await run(
      [raw('F1'), raw('F2', { line: 41 })],
      (ids) => [
        {
          id: ids[0],
          verdict: 'confirmed',
          reason: 'r',
          before: { there: true, cited: 'src/a.ts:30' },
        },
        { id: ids[1], verdict: 'confirmed', reason: 'r' },
      ],
      ['src/a.ts'],
      true,
    )
    const f2 = panel.blocking.find((f) => f.id === 'F2')
    assert.ok(f2)
    if (f2 === undefined) return
    f2.examiner = { stance: 'agree', severity: 'minor', reason: '', sameAs: 'F1' }
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    if (!v.ok) return
    assert.deepEqual(
      [v.verdict.blocking, v.verdict.blockingSecurity, v.verdict.blockingMinors],
      [1, 1, 0],
    )
    assert.equal(v.findings.before, undefined)
  })
})

describe('what the policy and the posted text do with it', () => {
  const HEAD = 'a'.repeat(40)
  const approvalInput = (over: Partial<PolicyInput['verdict']>): PolicyInput => ({
    verdict: {
      gate: 'REVISE',
      reasons: [],
      reviewedHead: HEAD,
      blocking: 1,
      blockingMinors: 1,
      blockingMajors: 0,
      blockingSecurity: 0,
      blockingIntent: 0,
      dropped: 0,
      refutedTrace: 0,
      questions: 0,
      nits: 0,
      earlierFixed: 0,
      earlierStill: 0,
      earlierUnsure: 0,
      lowered: 0,
      notOpened: [],
      riskFiles: [],
      lensesRan: ['correctness', 'intent'],
      redactions: 0,
      tooBig: false,
      unreadFiles: 0,
      deletionsUnsearched: false,
      ...over,
    },
    currentHead: HEAD,
    facts: {
      authorLogin: 'alice',
      viewerLogin: 'owner',
      authorAssociation: 'COLLABORATOR',
      fork: false,
      requestedOnlyViaTeam: false,
      teamsListable: true,
      repositoryId: '1001',
    },
    optIn: { approve: true, repositoryId: '1001' },
    labels: [],
    paused: false,
    files: [{ path: 'src/app.ts', oldPath: null, changedLines: ['+x'] }],
    preTrust: { hit: false, signals: [] },
    publish: 'post',
    approval: openApproval(HEAD),
  })

  it('an ordinary minor approves in balanced, where the same finding as security does not', () => {
    assert.deepEqual(decideWithSwitch(approvalInput({}), true), {
      kind: 'approve',
      reason: 'approved_with_comments',
    })
    assert.deepEqual(
      decideWithSwitch(approvalInput({ blockingMinors: 0, blockingSecurity: 1 }), true),
      {
        kind: 'comment',
        reason: 'findings',
      },
    )
  })

  const minor = (over = {}) => finding('s1', { severity: 'minor', category: 'security', ...over })

  it('the posted approval says it was there before, for the marked finding only, and approves', async () => {
    const outcome = outcomeOf({
      kept: [
        minor({ title: 'old weakness' }),
        minor({ id: 's2', title: 'new weakness', line: 12 }),
      ],
    })
    const first = outcome.panel.blocking.find((f) => f.title === 'old weakness')
    assert.ok(first)
    if (first === undefined) return
    first.thereBefore = true
    const t = build({ publish: 'post', approve: true, outcome })
    t.w.approveWith(() => ({ ok: true, reviewId: 9 }))
    await t.step()
    // two security minors: the unmarked one is still a security finding, so this is a Comment
    const sent = t.w.commented()[0]
    assert.ok(sent)
    const text = `${sent?.body ?? ''}\n${sent?.comments.map((c) => c.body).join('\n') ?? ''}`
    assert.equal(text.split(THERE_BEFORE_SENTENCE).length - 1, 1, text)
    assert.equal(t.w.approved().length, 0)

    const only = outcomeOf({ kept: [minor({ title: 'old weakness' })] })
    const mark = only.panel.blocking[0]
    assert.ok(mark)
    if (mark === undefined) return
    mark.thereBefore = true
    const u = build({ publish: 'post', approve: true, outcome: only })
    u.w.approveWith(() => ({ ok: true, reviewId: 10 }))
    await u.step()
    const approved = u.w.approved()[0]
    assert.ok(approved)
    const all = `${approved?.body ?? ''}\n${approved?.comments.map((c) => c.body).join('\n') ?? ''}`
    assert.equal(all.split(THERE_BEFORE_SENTENCE).length - 1, 1, all)
  })
})
