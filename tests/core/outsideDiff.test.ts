import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { authorMarkdown } from '../../src/core/authorText.js'
import { parseDiff } from '../../src/core/diffParse.js'
import {
  earlierFindingsOf,
  fingerprintOf,
  fixStands,
  joinLinkedEarlier,
} from '../../src/core/earlierFindings.js'
import { findingsViewOf } from '../../src/core/findingDismissals.js'
import { validateFindings } from '../../src/core/findings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { previewOf } from '../../src/core/listsView.js'
import { MAX_OUTSIDE_DIFF, fileAddress, placeNamed } from '../../src/core/outsideDiff.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelDeps, PanelOptions, PanelRequest } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { FINDING_SHAPE, reviewerPrompt } from '../../src/core/prompts.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import { asCleanedFinding } from '../../src/core/publisher.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import type { StoredReviewRecord } from '../../src/core/watch-ports.js'
import { plainFile } from '../fakes.js'
import { SMALL_DIFF, finding, rawFinding } from '../findingFixtures.js'
import { HEAD, JOB, build } from '../publishStepRig.js'

const diff = parseDiff(SMALL_DIFF)
const source = { pass: 'reviewer' as const, lens: 'intent' }
const run = (...findings: unknown[]) => validateFindings({ findings }, diff, source)

describe('a finding that names a file outside the diff', () => {
  it('is kept with no line, marked, beside the other findings', () => {
    const result = run(
      rawFinding('f1'),
      rawFinding('f2', { path: './docs/guide.md', line: 4, endLine: 6 }),
    )
    assert.ok(result.ok, JSON.stringify(result))
    assert.deepEqual(
      result.value.findings.map((f) => [f.path, f.line, f.endLine, f.anchor, f.outside]),
      [
        ['src/a.ts', 11, null, 'inline', undefined],
        ['docs/guide.md', null, null, 'general', { exists: false }],
      ],
    )
  })

  it('still has everything else about it checked and cleaned', () => {
    for (const over of [{ severity: 'huge' }, { line: -1 }, { title: '' }]) {
      assert.ok(!run(rawFinding('f1', { path: 'docs/guide.md', ...over })).ok)
    }
  })

  it('rejects the answer for any path that is not a plain path of the repository', () => {
    for (const path of [
      '/etc/passwd',
      '~/notes.md',
      '../secrets.txt',
      'docs/../../x',
      'docs/./x',
      'docs//x',
      'docs/',
      '.git/config',
      'https://evil.example/x.ts',
      'mailto:a@evil.example',
      'C:\\x\\y.ts',
      'docs\\x.md',
      'docs/x.md:12',
      'docs/a\nb.md',
      'docs/a\u0085b.md',
      'docs/a\u2028b.md',
      'docs/a\u202eb.md',
      'docs/<img>.md',
      'docs/`x`.md',
      'docs/[x](y).md',
      'docs/x.md ',
      ' docs/x.md',
      // a changed file written another way is a mistake about that file
      'a/src/a.ts',
      'b/src/b.ts',
      'SRC/A.ts',
      `docs/${'x'.repeat(520)}.md`,
    ]) {
      assert.ok(!run(rawFinding('f1', { path })).ok, JSON.stringify(path))
    }
  })

  it(`rejects an answer with more than ${MAX_OUTSIDE_DIFF} of them`, () => {
    const many = (n: number) =>
      run(...Array.from({ length: n }, (_, i) => rawFinding(`f${i}`, { path: `docs/${i}.md` })))
    assert.ok(many(MAX_OUTSIDE_DIFF).ok)
    const over = many(MAX_OUTSIDE_DIFF + 1)
    assert.ok(!over.ok)
    assert.equal(over.rejection.reason, 'path-not-in-diff')
    assert.equal(
      over.rejection.detail,
      'finding 4: more than 3 findings name a file that is not in the diff',
    )
  })
})

describe('what the finders are told', () => {
  it('still prefers the changed file, and says when another may be named', () => {
    assert.match(FINDING_SHAPE, /Name the changed file that causes the problem\./)
    assert.match(FINDING_SHAPE, /more than 3 of them is unusable/)
    assert.doesNotMatch(FINDING_SHAPE, /A path that is not in the diff makes the whole answer/)
  })
})

const ROOT = '/tmp/prowlet-ab12'

/** A pass's stream as `claude` writes it: the Reads it made, then its answer. */
function stream(answer: unknown, reads: readonly string[]): Ran {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  reads.forEach((path, i) => {
    const id = `t${i}`
    lines.push({
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `${ROOT}/${path}` } }],
      },
    })
    lines.push({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] },
    })
  })
  const result = JSON.stringify(answer)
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

type Shown = { id: string; path: string; severity: string; file?: string }

const shownFindings = (prompt: string): Shown[] => {
  const found = /Findings \(untrusted data\):\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)
  return JSON.parse(found?.[2] ?? '[]') as Shown[]
}

type StandIn = {
  intent?: unknown[]
  correctness?: unknown[]
  /** The cross-examiner links every finding to the first one it was shown. */
  linked?: boolean
  /** The refuter's verdict on every finding, and the files it opens. */
  verdict?: string
  opens?: string[]
  /** The follow-up pass's answer to every earlier finding. */
  followup?: { answer: string; cited: string; opens: string[] }
  diff?: string
  changed?: string[]
  /** The commit's files; the changed ones and `docs/guide.md` when left out. */
  files?: string[]
  options?: Partial<PanelOptions>
  /** A later push: its commit, and the files git lists as changed since a finding was raised. */
  push?: readonly string[]
  /** The hash of the title and description. */
  textHash?: string
}

/** The commit of a push after the one a finding was raised at. */
const NEXT = 'b'.repeat(40)

/** A whole review with a stand-in for `claude`. The checkout holds the changed files and `docs/guide.md`. */
async function review(spec: StandIn) {
  const prompts: string[] = []
  const changed = spec.changed ?? ['src/a.ts', 'src/b.ts']
  const processes: ProcessPort = {
    async run(_file, _args, options) {
      const prompt = options.stdin ?? ''
      prompts.push(prompt)
      if (prompt.startsWith('You are checking one pull request for intent')) {
        return stream({ findings: spec.intent ?? [] }, changed)
      }
      if (prompt.startsWith('You are reviewing one pull request for correctness')) {
        return stream({ findings: spec.correctness ?? [] }, changed)
      }
      if (prompt.startsWith('You are reviewing one pull request for security')) {
        return stream({ findings: [] }, changed)
      }
      if (prompt.startsWith('Below are numbered findings that an earlier review')) {
        const found = /Earlier findings \(untrusted data\):\n(`+)\n([\s\S]*?)\n\1/.exec(prompt)
        const asked = JSON.parse(found?.[2] ?? '[]') as { id: string }[]
        const { answer = 'still', cited = '', opens = [] } = spec.followup ?? {}
        return stream({ answers: asked.map(({ id }) => ({ id, answer, cited })) }, opens)
      }
      if (prompt.startsWith('Below are findings reported')) {
        const shown = shownFindings(prompt)
        const assessments = shown.map((f, i) => ({
          id: f.id,
          stance: 'agree',
          severity: f.severity,
          reason: '',
          ...(spec.linked === true && i > 0 ? { same_as: shown[0]?.id } : {}),
        }))
        return stream({ assessments }, [])
      }
      const verdicts = shownFindings(prompt).map((f) => ({
        id: f.id,
        verdict: spec.verdict ?? 'confirmed',
        rests_on: 'code',
        reason: 'looked',
        must_fix: true,
        must_fix_kind: 'purpose',
        must_fix_why: 'what it says it does does not happen',
      }))
      return stream({ verdicts }, spec.opens ?? ['src/a.ts'])
    },
  }
  const files = spec.files ?? [...new Set([...changed, 'docs/guide.md'])]
  const workspace: WorkspacePort = {
    checkout: async () => ({ ok: true, value: { root: ROOT } }),
    list: async () => files.map((path) => ({ path, kind: 'file' as const })),
    kernelHits: async () => [],
    treePaths: async () => files,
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
    ...(spec.textHash === undefined ? {} : { textHash: spec.textHash }),
    ...(spec.push === undefined ? {} : { changedSince: async () => spec.push ?? null }),
    commit: spec.push === undefined ? HEAD : NEXT,
    title: 'Add a divider',
    body: 'Adds a divider and documents it.',
    commitMessages: ['feat: add a divider'],
    diff: spec.diff ?? SMALL_DIFF,
    changedFiles: changed,
  }
  const result = await runPanel(deps, request, {
    ...DEFAULT_PANEL_OPTIONS,
    trace: false,
    lensesDisagree: 'hold',
    ...spec.options,
  })
  assert.ok(result.ok, JSON.stringify(result))
  const prompted = (start: string): string => prompts.find((p) => p.startsWith(start)) ?? ''
  return { panel: result.panel, diff: result.diff, prompted }
}

const UNCHANGED = rawFinding('f1', {
  path: 'docs/guide.md',
  category: 'other',
  title: 'The guide is not updated',
})
const ABSENT = rawFinding('f2', {
  path: 'docs/missing.md',
  severity: 'minor',
  category: 'other',
  title: 'The new page is missing',
})

const recordOf = (panel: PanelResult): StoredReviewRecord => ({
  ...buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 }),
})

const where = (panel: PanelResult) =>
  [...panel.blocking, ...panel.dropped]
    .map((f) => [f.path, f.line, f.anchor, f.outside?.exists ?? null, f.verdict])
    .sort()

describe('a whole review with a finding outside the diff', () => {
  it('finishes, keeps the other findings and says which files the checkout has', async () => {
    const run = await review({ intent: [UNCHANGED, ABSENT], correctness: [rawFinding('f1')] })
    assert.deepEqual(where(run.panel), [
      ['docs/guide.md', null, 'general', true, 'confirmed'],
      ['docs/missing.md', null, 'general', false, 'confirmed'],
      ['src/a.ts', 11, 'inline', null, 'confirmed'],
    ])
    assert.equal(run.panel.gate, 'REVISE')
    const told = shownFindings(run.prompted('Below are numbered claims'))
    assert.deepEqual(told.map((f) => [f.path, f.file]).sort(), [
      ['docs/guide.md', 'not changed by this pull request'],
      [
        'docs/missing.md',
        'not changed by this pull request, and there is no such file in the checkout',
      ],
      ['src/a.ts', undefined],
    ])
  })

  it('is disproved like any other, and stands when the checker could not open the file', async () => {
    const run = await review({
      intent: [UNCHANGED, ABSENT],
      verdict: 'refuted',
      opens: ['docs/guide.md'],
    })
    assert.deepEqual(where(run.panel), [
      ['docs/guide.md', null, 'general', true, 'refuted'],
      ['docs/missing.md', null, 'general', false, 'unverified'],
    ])
    assert.deepEqual(
      run.panel.blocking.map((f) => f.path),
      ['docs/missing.md'],
    )
  })

  it('holds the approval by itself, and is in the Comment with no inline comment', async () => {
    const run = await review({ intent: [UNCHANGED] })
    const t = build({
      publish: 'post',
      approve: true,
      outcome: { panel: run.panel, diff: run.diff },
    })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
    const posted = t.w.commented()[0]
    assert.ok(posted)
    assert.deepEqual(posted.comments ?? [], [])
    const link = fileAddress('acme/api', HEAD, 'docs/guide.md')
    assert.ok(posted.body.includes(`Not in the changed files: [guide.md](${link})`), posted.body)
  })

  it('has no link to a file the commit does not have, and leaves the others inline', async () => {
    const run = await review({ intent: [ABSENT], correctness: [rawFinding('f1')] })
    const t = build({ publish: 'post', outcome: { panel: run.panel, diff: run.diff } })
    await t.step()
    const posted = t.w.commented()[0]
    assert.ok(posted)
    assert.deepEqual(
      (posted.comments ?? []).map((c) => c.path),
      ['src/a.ts'],
    )
    assert.match(posted.body, /No such file at this commit: `docs\/missing\.md`$/m)
    assert.doesNotMatch(posted.body, /blob\/[0-9a-f]+\/docs/)
  })

  it('names a place the commit or the diff holds whatever it is called, and any other only when it is a file’s name', () => {
    const missing = { exists: false }
    for (const [path, outside, named] of [
      ['docs/my guide.md', { exists: true }, true],
      ['docs/my guide.md', { exists: false, deleted: true }, true],
      ['my docs', { exists: false, folder: true }, true],
      ['docs/my guide.md', missing, false],
      ['src/app/[id]/page.tsx', missing, true],
      ['docs/größe.md', missing, true],
      [`notes/ghp_${'Ab1'.repeat(12)}`, missing, false],
      ['ask the team', missing, false],
    ] as const) {
      assert.equal(placeNamed(path, outside), named, JSON.stringify([path, outside]))
    }
  })

  it('keeps the finding and leaves out a place that is only words', async () => {
    const words = 'please email the team about this release'
    const run = await review({ intent: [{ ...ABSENT, path: words }] })
    const t = build({ publish: 'post', outcome: { panel: run.panel, diff: run.diff } })
    await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes('The new page is missing'), body)
    assert.match(body, /: No such file at this commit$/m)
    assert.ok(!body.includes(words), body)
  })

  it('is labelled in a draft too', async () => {
    const run = await review({ intent: [ABSENT] })
    const t = build({ publish: 'draft', outcome: { panel: run.panel, diff: run.diff } })
    await t.step()
    const draft = t.w.created()[0]
    assert.match(draft?.body ?? '', /No such file at this commit: `docs\/missing\.md`$/m)
    assert.deepEqual(draft?.comments ?? [], [])
  })

  it('cannot be turned into an inline comment by a finding that claims a line', () => {
    const outside = finding('f1', { outside: { exists: true }, anchor: 'general', line: null })
    assert.ok(asCleanedFinding(outside))
    for (const over of [{ anchor: 'inline' as const }, { line: 11 }, { endLine: 12 }]) {
      assert.equal(asCleanedFinding({ ...outside, ...over }), null)
    }
  })
})

describe('reading the record of a finding outside the diff', () => {
  const make = async () => {
    const run = await review({ intent: [UNCHANGED, ABSENT] })
    return recordOf(run.panel)
  }

  it('keeps the mark, and reads a record made before it', async () => {
    const record = await make()
    assert.deepEqual(record.findings.map((f) => [f.file, f.line, f.outside]).sort(), [
      ['docs/guide.md', null, { exists: true }],
      ['docs/missing.md', null, { exists: false }],
    ])
    assert.match(record.findingsText, /No such file at this commit: docs\/missing\.md/)
    const old = {
      ...record,
      findings: record.findings.map((f) => {
        const copy = { ...f }
        delete copy.outside
        return copy
      }),
    }
    const view = findingsViewOf(old, {}, [])
    assert.deepEqual(
      view?.holding.map((f) => f.outside),
      [undefined, undefined],
    )
  })

  it('is labelled in the findings view, the inbox preview and the text for the author', async () => {
    const record = await make()
    assert.deepEqual(
      findingsViewOf(record, {}, [])?.holding.map((f) => f.outside),
      [{ exists: true }, { exists: false }],
    )
    assert.deepEqual(
      previewOf(record, record.jobId).findings.map((f) => f.outside),
      [{ exists: true }, { exists: false }],
    )
    const detail = pullDetail({ record: { ...record, postedKind: 'nothing' }, usage: [] })
    assert.deepEqual(
      detail?.findings.map((f) => f.outside),
      [{ exists: true }, { exists: false }],
    )
    const text = detail?.forAuthor ?? ''
    const link = fileAddress('acme/api', HEAD, 'docs/guide.md')
    assert.ok(text.includes(`(Not in the changed files: [\`docs/guide.md\`](${link}))`), text)
    assert.ok(text.includes('(No such file at this commit: `docs/missing.md`)'), text)
    assert.equal(authorMarkdown(detail?.findings ?? [], HEAD, 'acme/api'), text)
  })

  it('shows a hostile stored path as text, with no link', () => {
    const file = 'docs/`](https://evil.example)<!--x.md'
    const record = {
      ...recordStub,
      findings: [{ ...stubFinding, file, outside: { exists: true } }],
    }
    const text = pullDetail({ record, usage: [] })?.forAuthor ?? ''
    assert.doesNotMatch(text, /blob\/|<!--/)
    assert.match(
      text,
      /\(Not in the changed files: `docs\/'\]\(https:\/\/evil\.example\)&lt;!--x\.md`\)/,
    )
  })
})

describe('the next review of a finding outside the diff', () => {
  const first = async () => {
    const run = await review({ intent: [UNCHANGED] })
    return recordOf(run.panel)
  }
  const earlierOf = async () => {
    return earlierFindingsOf(await first())
  }
  const GUIDE_DIFF = [
    SMALL_DIFF.trimEnd(),
    'diff --git a/docs/guide.md b/docs/guide.md',
    '--- a/docs/guide.md',
    '+++ b/docs/guide.md',
    '@@ -1 +1,2 @@',
    ' guide',
    '+divider',
    '',
  ].join('\n')
  const joined = { diff: GUIDE_DIFF, changed: ['src/a.ts', 'src/b.ts', 'docs/guide.md'] }

  it('carries it, still labelled, while the diff leaves the file alone', async () => {
    const run = await review({ options: { earlier: await earlierOf() } })
    assert.deepEqual(where(run.panel), [['docs/guide.md', null, 'general', true, 'confirmed']])
  })

  it('is the same finding once the file joins the diff, no longer labelled', async () => {
    const again = rawFinding('f1', {
      path: 'docs/guide.md',
      category: 'other',
      title: 'The guide is not updated',
      line: 2,
    })
    const earlier = await earlierOf()
    const run = await review({ ...joined, intent: [again], options: { earlier } })
    assert.equal(run.panel.blocking.length, 1, 'folded into one, not two')
    assert.equal(run.panel.blocking[0]?.outside, undefined)
    assert.equal(
      fingerprintOf('docs/guide.md', 'other', 'The guide is not updated'),
      earlier[0]?.key,
    )
  })

  it('is cleared by a cited fix like any other', async () => {
    const run = await review({
      ...joined,
      followup: { answer: 'fixed', cited: 'docs/guide.md:2 adds it', opens: ['docs/guide.md'] },
      push: ['docs/guide.md'],
      options: { earlier: await earlierOf() },
    })
    assert.deepEqual(where(run.panel), [])
    assert.equal(run.panel.gate, 'PASS')
  })

  it('can be dismissed, and then holds nothing', async () => {
    const record = await first()
    const held = findingsViewOf(record, {}, [])?.holding[0]
    assert.ok(held)
    const dismissed = new Map([
      [held.key, { at: 1, severity: held.severity, security: held.security }],
    ])
    const run = await review({ intent: [UNCHANGED], options: { dismissed } })
    assert.deepEqual(run.panel.blocking, [])
    assert.deepEqual(
      run.panel.dismissed?.map((d) => d.finding.outside),
      [{ exists: true }],
    )
  })
})

const stubFinding = {
  id: 'F1',
  severity: 'major',
  category: 'other',
  file: 'docs/a.md',
  line: null,
  endLine: null,
  text: 'A title\nA body.',
  kept: true,
  lens: 'intent',
  verdict: 'confirmed',
}
const recordStub: StoredReviewRecord = {
  jobId: 1,
  repo: 'acme/api',
  number: 1,
  headSha: HEAD,
  baseSha: HEAD,
  gate: 'REVISE',
  reasons: [],
  findingsText: '',
  findings: [],
  draftText: null,
  coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'nothing',
  reviewId: null,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: 1,
}

const DELETE_GUIDE = [
  SMALL_DIFF.trimEnd(),
  'diff --git a/docs/guide.md b/docs/guide.md',
  'deleted file mode 100644',
  '--- a/docs/guide.md',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-guide',
  '',
].join('\n')
const EDIT_GUIDE = [
  SMALL_DIFF.trimEnd(),
  'diff --git a/docs/guide.md b/docs/guide.md',
  '--- a/docs/guide.md',
  '+++ b/docs/guide.md',
  '@@ -1 +1,2 @@',
  ' guide',
  '+divider',
  '',
].join('\n')
const WITH_GUIDE = ['src/a.ts', 'src/b.ts', 'docs/guide.md']
const deleted = { diff: DELETE_GUIDE, changed: WITH_GUIDE, files: ['src/a.ts', 'src/b.ts'] }
/** The same as a later push that lists the guide as changed: what holds a finding is then that its file is gone. */
const deletedLater = { ...deleted, push: ['docs/guide.md'] }
const edited = { diff: EDIT_GUIDE, changed: WITH_GUIDE }
const earlierAfter = async (spec: StandIn) =>
  earlierFindingsOf(recordOf((await review(spec)).panel))

describe('what never clears a finding outside the diff', () => {
  const fixed = { answer: 'fixed', cited: 'docs/guide.md is gone', opens: [] as string[] }

  it('is not cleared by a push that deletes its file, then or later', async () => {
    let earlier = await earlierAfter({ intent: [UNCHANGED] })
    for (const push of [1, 2]) {
      const spec = { ...deletedLater, followup: fixed, options: { earlier } }
      const run = await review(spec)
      assert.equal(run.panel.blocking.length, 1, `push ${push}`)
      assert.equal(run.panel.gate, 'REVISE', `push ${push}`)
      earlier = earlierFindingsOf(recordOf(run.panel))
    }
  })

  it('is not cleared by deleting the file after a push that changed it', async () => {
    const first = await earlierAfter({ intent: [UNCHANGED] })
    const second = await earlierAfter({ ...edited, options: { earlier: first } })
    const run = await review({ ...deletedLater, followup: fixed, options: { earlier: second } })
    assert.equal(run.panel.blocking.length, 1)
  })

  it('keeps that when the finding is reported again on the changed file and then deleted', async () => {
    const first = await earlierAfter({ intent: [UNCHANGED] })
    const again = { ...UNCHANGED, line: 2 }
    const second = await earlierAfter({ ...edited, intent: [again], options: { earlier: first } })
    assert.equal(second.length, 1)
    const run = await review({ ...deletedLater, followup: fixed, options: { earlier: second } })
    assert.equal(run.panel.blocking.length, 1)
  })

  it('refuses the deletion itself, apart from the file being absent', () => {
    const base = { path: 'docs/guide.md', cited: 'gone', opened: new Set<string>() }
    const fate = { kind: 'deleted' as const }
    assert.equal(fixStands({ ...base, fate }), true)
    assert.equal(fixStands({ ...base, fate, wasOutside: true }), false)
  })

  it('is not cleared by a fixed answer on a missing file, whatever the pass says it opened', async () => {
    const earlier = await earlierAfter({ intent: [ABSENT] })
    const run = await review({
      followup: { answer: 'fixed', cited: 'docs/missing.md:1 adds it', opens: ['docs/missing.md'] },
      push: ['docs/missing.md'],
      options: { earlier },
    })
    assert.deepEqual(where(run.panel), [['docs/missing.md', null, 'general', false, 'confirmed']])
    assert.match(
      run.prompted('Below are numbered findings that an earlier review'),
      /there is no such file in the checkout/,
    )
  })

  it('cannot be refuted or given a lower severity when the commit has no such file', async () => {
    const run = await review({
      intent: [rawFinding('f1', { path: 'DOCS/guide.md', category: 'other' })],
      verdict: 'refuted',
      opens: ['DOCS/guide.md'],
    })
    assert.deepEqual(
      run.panel.blocking.map((f) => [f.path, f.verdict]),
      [['DOCS/guide.md', 'unverified']],
    )
  })

  it('loses its label when carried into a review whose diff changes the file', async () => {
    const earlier = await earlierAfter({ intent: [UNCHANGED] })
    const run = await review({ ...edited, options: { earlier } })
    assert.deepEqual(
      run.panel.blocking.map((f) => [f.path, f.outside]),
      [['docs/guide.md', undefined]],
    )
  })
})

describe('a path that is nearly a changed file, or names nothing', () => {
  const nested = parseDiff(
    [
      'diff --git a/api/src/c.ts b/api/src/c.ts',
      '--- a/api/src/c.ts',
      '+++ b/api/src/c.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '',
    ].join('\n'),
  )

  it('rejects a path that ends, or is ended by, a changed path', () => {
    for (const path of ['api/src/a.ts', 'web/SRC/b.ts']) {
      assert.ok(!run(rawFinding('f1', { path })).ok, path)
    }
    const short = validateFindings(
      { findings: [rawFinding('f1', { path: 'src/c.ts' })] },
      nested,
      source,
    )
    assert.ok(!short.ok)
    assert.ok(run(rawFinding('f1', { path: 'other/c.ts' })).ok)
  })

  it('keeps such a path when the commit has a file of that very name, which is no slip', () => {
    const at = (path: string, inCommit: string[]) =>
      validateFindings(
        { findings: [rawFinding('f1', { path })] },
        nested,
        source,
        new Set(inCommit),
      )
    assert.ok(at('web/api/src/c.ts', ['api/src/c.ts', 'web/api/src/c.ts']).ok)
    assert.ok(at('src/c.ts', ['api/src/c.ts', 'src/c.ts']).ok)
    assert.ok(!at('src/c.ts', ['api/src/c.ts']).ok)
    assert.ok(
      !at('API/src/c.ts', ['api/src/c.ts', 'API/src/c.ts']).ok,
      'another case of a changed file',
    )
  })

  it('says there is no such file, or that it is a folder', async () => {
    const at = (path: string, i: number) => rawFinding(`f${i}`, { path, title: `t ${path}` })
    const result = await review({
      intent: ['a.ts', 'Docs/Guide.md', 'docs/gu\u0456de.md'].map(at),
      correctness: ['docs', 'docs/guide.md'].map((path, i) => at(path, i + 3)),
    })
    const t = build({ publish: 'post', outcome: { panel: result.panel, diff: result.diff } })
    await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    for (const words of [
      'No such file at this commit: `a.ts`\n',
      'No such file at this commit: `Docs/Guide.md`\n',
      'No such file at this commit: `docs/gu\u0456de.md`\n',
      'A folder, not a file: `docs`\n',
      'Not in the changed files: [guide.md](',
    ]) {
      assert.ok(body.includes(words), `${words}\n${body}`)
    }
    const told = shownFindings(result.prompted('Below are numbered claims'))
    assert.equal(told.find((f) => f.path === 'docs')?.file, 'a folder, not a file')
    assert.equal(findingsViewOf(recordOf(result.panel), {}, [])?.holding.length, 5)
  })

  it('asks for another file only for a claim of the text, never for an unchanged caller', () => {
    for (const text of [
      FINDING_SHAPE,
      reviewerPrompt({ title: 't', diff: SMALL_DIFF, paths: [] }),
    ]) {
      assert.match(text, /title, the description or a commit message claims was done/)
      assert.match(text, /A caller or other code that was not updated is not this case/)
      assert.doesNotMatch(text, /claimed or needed/)
    }
  })
})

describe('how a finding outside the diff goes away', () => {
  const CLEARS =
    'It clears when the file is changed and a review sees it fixed, or when the maintainer dismisses it.'

  it('is said wherever it is posted', async () => {
    const result = await review({ intent: [UNCHANGED] })
    const outcome = { panel: result.panel, diff: result.diff }
    for (const publish of ['post', 'draft'] as const) {
      const t = build({ publish, outcome })
      await t.step()
      const body = (publish === 'post' ? t.w.commented() : t.w.created())[0]?.body ?? ''
      assert.ok(body.includes(CLEARS), body)
    }
    const record = { ...recordOf(result.panel), postedKind: 'nothing' as const }
    assert.ok(pullDetail({ record, usage: [] })?.forAuthor?.includes(CLEARS))
  })

  const posted = async (result: { panel: PanelResult; diff: string }): Promise<string> => {
    const outcome = { panel: result.panel, diff: result.diff }
    const t = build({ publish: 'post', outcome })
    await t.step()
    return t.w.commented()[0]?.body ?? ''
  }
  const times = (text: string, words: string): number => text.split(words).length - 1

  it('is still said once a push has deleted its file, with the label', async () => {
    const earlier = await earlierAfter({ intent: [UNCHANGED] })
    const followup = { answer: 'fixed', cited: 'docs/guide.md is gone', opens: [] as string[] }
    const again = { ...UNCHANGED, line: 1 }
    for (const intent of [[], [again]]) {
      const run = await review({ ...deleted, intent, followup, options: { earlier } })
      assert.deepEqual(
        run.panel.blocking.map((f) => [f.path, f.line, f.anchor, f.outside]),
        [['docs/guide.md', null, 'general', { exists: false, deleted: true }]],
      )
      const body = await posted(run)
      assert.match(body, /No such file at this commit: `docs\/guide\.md`$/m)
      assert.equal(times(body, CLEARS), 1, body)
    }
  })

  it('is said once when two passes report the same claim, which is one place', async () => {
    const run = await review({ intent: [UNCHANGED], correctness: [UNCHANGED], linked: true })
    const body = await posted(run)
    assert.doesNotMatch(body, /same problem also shows|The same goes for/i)
    assert.equal(times(body, CLEARS), 1, body)
    const record = { ...recordOf(run.panel), postedKind: 'nothing' as const }
    const forAuthor = pullDetail({ record, usage: [] })?.forAuthor ?? ''
    assert.match(forAuthor, /docs\/guide\.md/)
    assert.doesNotMatch(forAuthor, /Also at/)
  })

  it('reads as a sentence when it is folded into a finding on a changed line', async () => {
    const run = await review({ intent: [UNCHANGED], correctness: [rawFinding('f1')], linked: true })
    const t = build({ publish: 'post', outcome: { panel: run.panel, diff: run.diff } })
    await t.step()
    const comment = t.w.commented()[0]
    const all = [comment?.body ?? '', ...(comment?.comments ?? []).map((c) => c.body)].join('\n')
    assert.doesNotMatch(all, /stays until then|: It clears/)
    assert.match(all, /The same goes for [^\n]*guide\.md/)
    assert.equal(times(all, 'when the maintainer dismisses it'), 1, all)
  })

  it('is not said of a nit, which the next review does not carry', async () => {
    const run = await review({ intent: [{ ...UNCHANGED, severity: 'nit' }] })
    const t = build({ publish: 'post', outcome: { panel: run.panel, diff: run.diff } })
    await t.step()
    const body = [...t.w.commented(), ...t.w.approved()].map((r) => r.body).join('\n')
    assert.match(body, /docs\/guide\.md/)
    assert.ok(!body.includes(CLEARS), body)
  })

  it('is said by a request for changes that stands only on it', async () => {
    const result = await review({
      intent: [{ ...UNCHANGED, severity: 'blocker' }],
      opens: ['docs/guide.md'],
    })
    const t = build({
      publish: 'post',
      requestChanges: true,
      outcome: {
        // the second check agreed
        panel: {
          ...result.panel,
          blocking: result.panel.blocking.map((one) => ({ ...one, confirmedTwice: true as const })),
        },
        diff: result.diff,
      },
    })
    await t.step()
    const body = t.w.changed()[0]?.body ?? ''
    assert.ok(body.includes(CLEARS), body)
  })
})

describe('a follow-up of a finding outside the diff', () => {
  const answered = { answer: 'fixed', cited: 'docs/guide.md:1 says it', opens: ['docs/guide.md'] }
  const after = async (spec: StandIn) => {
    const earlier = await earlierAfter({ intent: [UNCHANGED], textHash: 'h0' })
    return (await review({ followup: answered, ...spec, options: { earlier } })).panel
  }

  it('clears a serious one once its own file was opened, cited and changed since it was raised', async () => {
    const panel = await after({ push: ['docs/guide.md'] })
    assert.deepEqual(where(panel), [])
    assert.equal(panel.gate, 'PASS')
  })

  it('keeps it while its own file is as it was, whatever else changed', async () => {
    for (const spec of [
      {},
      { push: [] },
      { push: ['src/a.ts'], textHash: 'h0' },
      // the description was corrected, which the posted words say does not clear it
      { push: ['src/a.ts'], textHash: 'h1' },
      {
        push: ['src/a.ts'],
        followup: { ...answered, cited: 'src/a.ts:11', opens: ['src/a.ts', 'docs/guide.md'] },
      },
      // changed, but not opened
      { push: ['docs/guide.md'], followup: { ...answered, opens: ['src/a.ts'] } },
    ]) {
      assert.equal((await after(spec)).blocking.length, 1, JSON.stringify(spec))
    }
  })

  it('asks the same of a minor one that another pass reported', async () => {
    const minor = { ...UNCHANGED, severity: 'minor', category: 'maintainability', claim: false }
    const earlier = await earlierAfter({ correctness: [minor], textHash: 'h0' })
    assert.equal(earlier.length, 1)
    for (const [push, left] of [
      [['src/a.ts'], 1],
      [['docs/guide.md'], 0],
    ] as const) {
      const run = await review({ followup: answered, push: [...push], options: { earlier } })
      assert.equal(run.panel.blocking.length, left, push.join())
    }
  })

  it('keeps one that is linked with a finding on a changed file until its own file changes', async () => {
    const onDiff = rawFinding('f2', { category: 'other', title: 'The divider is not documented' })
    const record = recordOf((await review({ intent: [UNCHANGED, onDiff], linked: true })).panel)
    const joined = joinLinkedEarlier(earlierFindingsOf(record), record)
    assert.equal(joined.length, 1)
    const both = { ...answered, opens: ['docs/guide.md', 'src/a.ts'], cited: 'src/a.ts:11' }
    const held = await review({ followup: both, push: ['src/a.ts'], options: { earlier: joined } })
    assert.equal(held.panel.blocking.length, 2)
    const done = await review({
      followup: both,
      push: ['src/a.ts', 'docs/guide.md'],
      options: { earlier: joined },
    })
    assert.equal(done.panel.blocking.length, 0)
    const prompt = held.prompted('Below are numbered findings that an earlier review')
    assert.equal(prompt.split('not changed by this pull request').length, 2, 'said of one part')
  })

  it('keeps the commit it was first raised at through every later review', async () => {
    let earlier = await earlierAfter({ intent: [UNCHANGED] })
    for (const spec of [
      { push: [] },
      { ...edited, push: [], intent: [{ ...UNCHANGED, line: 2 }] },
    ]) {
      const run = await review({ ...spec, options: { earlier } })
      earlier = earlierFindingsOf(recordOf(run.panel))
      assert.deepEqual(
        earlier.map((one) => [one.raised?.head, one.wasOutside]),
        [[HEAD, true]],
      )
    }
  })
})
