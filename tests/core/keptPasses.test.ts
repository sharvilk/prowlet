import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { KEPT_BODY_CHARS, createPassKeeper, openedDiffers } from '../../src/core/keptPasses.js'
import type { PassKeeper } from '../../src/core/keptPasses.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { parseFindings } from '../../src/core/passOutput.js'
import type { PassName } from '../../src/core/budget.js'
import type { ToolCall } from '../../src/core/streamRun.js'
import { shownNote } from '../../src/core/noteAside.js'
import type { KeptPassRow } from '../../src/core/keptPasses.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { RECORDED_PRINT_LIMIT } from '../fixtures/usageLimit.js'
import { DAY, OTHER, ROOMY, THREE, keptStore, label, sha, turn } from '../keptRig.js'
import type { Kept, Turn } from '../keptRig.js'
import { WIDE, added, passOf } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'

const panelOf = (result: PanelReviewResult): PanelResult => {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}

const PARTS = (pass: string): string[] =>
  ['trace', 'correctness', 'intent', 'security'].map((p) => `${p} ${pass}`)

const finding = (path: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    findings: [
      {
        id: 'f1',
        severity: 'major',
        category: 'correctness',
        path,
        line: 3,
        title: 'the total is wrong',
        body: 'see https://example.com/x for why; it breaks when the list is empty',
        evidence: 'x2',
        ...over,
      },
    ],
  })

/** The first pass of the third part meets the given end. */
const stopAt =
  (end: Answer) =>
  (pass: string, prompt: string): Answer => {
    const at = label(prompt)
    if (at === 'trace c') return end
    if (at === 'correctness a') return { text: finding('a/f.ts') }
    return {}
  }
const LIMIT: Answer = { over: RECORDED_PRINT_LIMIT }
const KILL: Answer = { over: { aborted: true } }
const answers = (_pass: string, prompt: string): Answer =>
  label(prompt) === 'correctness a' ? { text: finding('a/f.ts') } : {}

describe('a kept pass and a fix', () => {
  let kept: Kept
  beforeEach(async () => (kept = await keptStore()))
  afterEach(() => kept.close())

  const fixesOf = async (fix: string) => {
    const reply = (_pass: string, prompt: string): Answer =>
      label(prompt) === 'correctness a' ? { text: finding('a/f.ts', { fix }) } : {}
    await turn(kept, { reply })
    await kept.reopen()
    const second = await turn(kept)
    return { passes: second.passes, fixes: panelOf(second.result).blocking.map((f) => f.fix) }
  }

  it('gives the fix back with the finding it took', async () => {
    const { passes, fixes } = await fixesOf('Guard the empty list.')
    assert.ok(!passes.includes('correctness a'))
    assert.deepEqual(fixes, ['Guard the empty list.'])
  })
})

describe('a big review stopped part way', () => {
  let kept: Kept
  beforeEach(async () => (kept = await keptStore()))
  afterEach(() => kept.close())

  const stopped = async (end: Answer, over: Turn = {}) => {
    const first = await turn(kept, { ...over, reply: stopAt(end) })
    assert.ok(!first.result.ok)
    return first
  }

  for (const [name, end, kind] of [
    ['a usage limit', LIMIT, 'usage-limit'],
    ['a kill', KILL, 'aborted'],
  ] as const) {
    it(`reads only what was left after ${name}, and charges only that`, async () => {
      const first = await stopped(end)
      assert.ok(!first.result.ok)
      assert.equal(first.result.failure.kind, kind)
      await kept.reopen()
      const second = await turn(kept, { reply: answers })
      assert.deepEqual(second.passes.slice(0, 4), PARTS('c'))
      assert.deepEqual(second.passes.slice(4), ['across', 'cross', 'verifier'])
      const panel = panelOf(second.result)
      // the diagnosis and the eight passes of the first two parts
      assert.equal(panel.big?.reused, 9)
      assert.equal(panel.passRecords.filter((r) => r.kept === true).length, 9)
      assert.equal(Math.round(panel.costUsd * 100), second.calls.length)
      // a taken pass is charged nothing: the four passes of the third part and the pass across are all that cost
      assert.equal(
        Math.round(panel.lenses.reduce((n, l) => n + (l.ran ? l.costUsd : 0), 0) * 100),
        5,
      )
      assert.deepEqual(
        panel.blocking.map((f) => [f.path, f.line, f.title]),
        [['a/f.ts', 3, 'the total is wrong']],
      )
      assert.equal(panel.signals.linksRemoved, 1)
      assert.equal(panel.coverage.filesCovered.length, 3)
    })
  }

  const altered = (name: string): Sized[] =>
    THREE.map(([path, lines, text]): Sized =>
      path === name ? [path, lines, `${text}y`] : [path, lines, text ?? WIDE],
    )

  it('reads the part a new commit touches, and the pass that compares the words with the code', async () => {
    await stopped(LIMIT)
    const second = await turn(kept, {
      files: altered('c/f.ts'),
      commit: sha(2),
      messages: ['one', 'two'],
      changed: ['c/f.ts'],
      reply: answers,
    })
    // the earlier plan is kept, so the diagnosis is not asked; the two finished parts are read for intent only
    assert.deepEqual(second.passes, [
      'intent a',
      'intent b',
      ...PARTS('c'),
      'across',
      'cross',
      'verifier',
    ])
    assert.equal(panelOf(second.result).big?.reused, 7)
  })

  it('reads a pass again when a file of another part that it opened is changed', async () => {
    const opens = (pass: string, prompt: string): Answer =>
      label(prompt) === 'correctness a'
        ? { reads: ['a/f.ts', 'c/f.ts'] }
        : stopAt(LIMIT)(pass, prompt)
    await turn(kept, { reply: opens })
    const second = await turn(kept, {
      files: altered('c/f.ts'),
      commit: sha(2),
      changed: ['c/f.ts'],
      reply: answers,
    })
    assert.ok(second.passes.includes('correctness a'))
    assert.ok(!second.passes.includes('security a'))
    assert.ok(!second.passes.includes('correctness b'))
  })

  it('sends a kept finding to the refuter on the new commit, which may find it fixed', async () => {
    await stopped(LIMIT)
    const second = await turn(kept, {
      files: altered('c/f.ts'),
      commit: sha(2),
      changed: ['c/f.ts'],
      reply: (pass) =>
        pass === 'verifier'
          ? {
              reads: ['a/f.ts'],
              text: JSON.stringify({
                verdicts: [{ id: 'F1', verdict: 'refuted', reason: 'the total is right now' }],
              }),
            }
          : {},
    })
    assert.ok(!second.passes.includes('correctness a'))
    const asked = second.calls.find((call) => passOf(call.prompt) === 'verifier')
    assert.ok(asked?.prompt.includes('the total is wrong'))
    const panel = panelOf(second.result)
    assert.deepEqual(panel.blocking, [])
    assert.equal(panel.dropped.length, 1)
  })

  const planned = async (files: Sized[], changed: string[]) => {
    await stopped(LIMIT)
    return turn(kept, { files, commit: sha(2), changed, reply: answers })
  }

  it('puts a file in a new folder in a part of its own and asks for no new plan', async () => {
    const second = await planned([...altered(''), ['d/g.ts', 20]], ['d/g.ts'])
    assert.ok(!second.passes.includes('diagnosis'))
    // the finished parts stand, but for the pass that compares words with code
    assert.ok(!second.passes.includes('correctness a'))
    assert.ok(second.passes.includes('correctness d'))
  })

  it('asks for a new plan when more than a quarter of the files are new', async () => {
    const second = await planned(
      [...altered(''), ['d/g.ts', 20], ['e/g.ts', 20]],
      ['d/g.ts', 'e/g.ts'],
    )
    assert.equal(second.passes[0], 'diagnosis')
  })

  it('asks for a new plan when nothing of the earlier one is left', async () => {
    const second = await planned([['z/f.ts', 3200, WIDE]], ['a/f.ts', 'b/f.ts', 'c/f.ts', 'z/f.ts'])
    assert.equal(second.passes[0], 'diagnosis')
  })

  it('drops a file that left the change and leaves the other parts as they were', async () => {
    const second = await planned(altered('').slice(1), ['a/f.ts'])
    assert.ok(!second.passes.includes('diagnosis'))
    assert.ok(!second.passes.includes('correctness b'))
  })

  const searching =
    (search: NonNullable<Answer['searches']>[number]) =>
    (pass: string, prompt: string): Answer =>
      label(prompt) === 'correctness a'
        ? { reads: ['a/f.ts'], searches: [search] }
        : stopAt(LIMIT)(pass, prompt)

  const afterSearch = async (search: NonNullable<Answer['searches']>[number]) => {
    await turn(kept, { reply: searching(search) })
    const second = await turn(kept, { commit: sha(2), changed: ['lib/sub/x.ts'], reply: answers })
    return second.passes.includes('correctness a')
  }

  const SEARCHES: [string, NonNullable<Answer['searches']>[number], boolean][] = [
    ['a Grep of a folder', { name: 'Grep', input: { pattern: 'x', path: 'lib' } }, true],
    ['a Grep of a file', { name: 'Grep', input: { pattern: 'x', path: 'lib/sub/x.ts' } }, true],
    ['a Grep elsewhere', { name: 'Grep', input: { pattern: 'x', path: 'b' } }, false],
    ['a Grep of everything', { name: 'Grep', input: { pattern: 'x' } }, false],
    [
      'a Grep of the checkout itself',
      { name: 'Grep', input: { pattern: 'x', path: '/tmp/prowlet-big' } },
      false,
    ],
    ['a Glob in a folder', { name: 'Glob', input: { pattern: '*.ts', path: 'lib' } }, true],
    ['a Glob naming a folder', { name: 'Glob', input: { pattern: 'lib/**/*.ts' } }, true],
    [
      'a Glob naming a folder under its path',
      { name: 'Glob', input: { pattern: 'sub/*', path: 'lib' } },
      true,
    ],
    [
      'a Glob beside the change',
      { name: 'Glob', input: { pattern: 'other/*', path: 'lib' } },
      false,
    ],
    ['a Glob of everything', { name: 'Glob', input: { pattern: '**/*.ts' } }, false],
  ]
  for (const [name, search, again] of SEARCHES) {
    it(`${again ? 'reads again' : 'takes'} a pass after ${name}`, async () => {
      assert.equal(await afterSearch(search), again)
    })
  }

  it('reads a pass again when a file it opened differs, changed by the diff or not', async () => {
    const opens = (pass: string, prompt: string): Answer =>
      label(prompt).endsWith(' a') && passOf(prompt) !== 'diagnosis'
        ? { reads: ['a/f.ts', OTHER] }
        : stopAt(LIMIT)(pass, prompt)
    const first = await turn(kept, { reply: opens })
    assert.ok(!first.result.ok)
    const second = await turn(kept, { commit: sha(2), changed: [OTHER], reply: answers })
    assert.deepEqual(second.passes.slice(0, 4), PARTS('a'))
    assert.deepEqual(second.passes.slice(4, 8), PARTS('c'))
    assert.ok(!second.passes.includes('correctness b'))
  })

  it('takes nothing that opened a file when git cannot say what changed', async () => {
    await stopped(LIMIT)
    const second = await turn(kept, { commit: sha(2), changed: null, reply: answers })
    // only the plan, which opens nothing, is taken
    assert.equal(panelOf(second.result).big?.reused, 1)
  })

  const rerun = async (over: Turn): Promise<number> => {
    await stopped(LIMIT)
    const second = await turn(kept, { reply: answers, ...over })
    return panelOf(second.result).big?.reused ?? 0
  }

  it('reads everything again under another version of PRowlet', async () => {
    assert.equal(await rerun({ settings: kept.settings({ version: '1.0.1' }) }), 0)
  })

  it('reads a pass again under another model', async () => {
    // the traces keep their own model
    assert.equal(await rerun({ options: { ...ROOMY, model: 'sonnet-x' } }), 2)
  })

  it('reads a pass again under another effort', async () => {
    assert.equal(await rerun({ options: { ...ROOMY, effort: 'high' } }), 2)
  })

  it('reads a pass again when a note changes what it is told', async () => {
    const note = shownNote(
      { id: 'N1', fact: 'the lists are never empty', from: 'you', added: '2026-12-24' },
      'repository',
      'octo/app',
    )
    const notes = { list: [note], repo: 'octo/app' }
    assert.equal(await rerun({ options: { ...ROOMY, notes } }), 1)
  })

  it('takes no pass older than two days', async () => {
    await stopped(LIMIT)
    kept.clock.now += 2 * DAY
    const second = await turn(kept, { reply: answers })
    assert.equal(panelOf(second.result).big?.reused, undefined)
  })

  it('takes a row that cannot be read for no row', async () => {
    for (const body of [
      'not json',
      '{}',
      '{"reads":[],"findings":[{}]}',
      '{"reads":[1],"findings":[]}',
      JSON.stringify({ reads: [], findings: [{ signals: { redactionKinds: {} } }] }),
    ]) {
      kept.store.clearKeptPasses()
      await stopped(LIMIT)
      const found = kept.settings().find
      const settings = kept.settings({
        find: (hash): KeptPassRow | null => {
          const row = found(hash)
          return row === null ? null : { ...row, body }
        },
      })
      const second = await turn(kept, { settings, reply: answers })
      assert.equal(panelOf(second.result).big?.reused, undefined, body)
    }
  })

  it('goes on when the store cannot be read or written', async () => {
    const boom = (): never => {
      throw new Error('disk full')
    }
    const run = await turn(kept, {
      settings: kept.settings({ find: boom, save: boom }),
      reply: answers,
    })
    assert.ok(run.result.ok)
  })

  it('never takes the pass across, the checks or the second reading', async () => {
    await turn(kept, { reply: answers })
    const again = await turn(kept, { reply: answers })
    assert.deepEqual(again.passes, ['across', 'cross', 'verifier'])
  })

  it('keeps nothing and takes nothing without settings', async () => {
    await turn(kept, { settings: null })
    const again = await turn(kept, { settings: null })
    assert.equal(again.passes.length, 14)
  })
})

describe('whether an opened file differs', () => {
  it('compares names as the file system does, and a folder covers its files', () => {
    assert.equal(openedDiffers(['src/A.ts'], ['src/a.ts']), true)
    // as git writes it, with a capital letter on either side
    assert.equal(openedDiffers(['src/App.tsx'], ['src/App.tsx']), true)
    assert.equal(openedDiffers(['src/app.tsx'], ['src/App.tsx']), true)
    assert.equal(openedDiffers(['src/'], ['src/a.ts']), true)
    assert.equal(openedDiffers(['src/a.ts'], ['src/b.ts']), false)
    assert.equal(openedDiffers(['prowlet-inert-AGENTS.md'], ['AGENTS.md']), true)
    assert.equal(openedDiffers(['docs/prowlet-inert-claude/x.md'], ['.claude/x.md']), true)
    assert.equal(openedDiffers(['prowlet-inert-AGENTS.md'], ['src/b.ts']), false)
  })
})

describe('what is not kept', () => {
  const diff = parseDiff(added('a/f.ts', 10))
  const saved = (
    over: {
      forbiddenRefused?: number
      reads?: string[]
      text?: string
      calls?: ToolCall[]
      pass?: PassName
    } = {},
  ): number => {
    let rows = 0
    const keeper: PassKeeper = createPassKeeper({
      settings: {
        version: '1',
        base: 'main',
        now: () => 0,
        find: () => null,
        save: () => void rows++,
      },
      hash: () => 'h',
      commit: sha(1),
      roots: ['/checkout'],
      diff,
      inCommit: new Set(['a/f.ts']),
      approving: true,
    })
    const read = parseFindings(finding('a/f.ts'), diff, { pass: 'reviewer', lens: 'trace' })
    assert.ok(read.ok)
    const content =
      over.text === undefined
        ? read.value
        : {
            ...read.value,
            findings: read.value.findings.map((f) => ({ ...f, evidence: over.text ?? null })),
          }
    const ask = {
      pass: over.pass ?? 'trace',
      same: 'p',
      model: null,
      effort: 'medium',
      tools: [],
    }
    keeper.save(ask, content, {
      toolCalls:
        over.calls ??
        (over.reads ?? ['/checkout/a/f.ts']).map((path) => ({
          tool: 'Read',
          path,
          offset: null,
          limit: null,
          ok: true,
        })),
      forbiddenRefused: over.forbiddenRefused ?? 0,
    })
    return rows
  }

  it('a finished pass is kept', () => assert.equal(saved(), 1))

  it('a pass that was refused a tool', () => assert.equal(saved({ forbiddenRefused: 1 }), 0))

  for (const [name, call] of [
    ['a call that worked on a path it may not', { forbidden: true as const }],
    ['a path too long to record', { pathTooLong: true as const }],
    ['a Glob pattern too long to record', { patternTooLong: true as const }],
  ] as const) {
    it(`a pass with ${name}`, () => {
      const glob: ToolCall = { tool: 'Glob', path: null, offset: null, limit: null, ok: true }
      assert.equal(saved({ calls: [glob] }), 1)
      assert.equal(saved({ calls: [{ ...glob, ...call }] }), 0)
    })
  }

  it('any pass that reads the newest commit: a second reading, a check, the pass across', () => {
    const never: PassName[] = [
      'deep-trace',
      'top-up',
      'followup',
      'cross',
      'verifier',
      'tiebreak',
      'reading',
      'across',
    ]
    for (const pass of never) assert.equal(saved({ pass }), 0, pass)
  })

  it('a pass that named a path outside the checkout', () =>
    assert.equal(saved({ reads: ['/etc/hosts'] }), 0))

  it('a pass whose answer still holds something that looks like a secret', () =>
    assert.equal(saved({ text: 'key = ghp_abcdefghijklmnopqrstuvwxyz0123456789' }), 0))

  it('a pass whose answer is longer than a row may be', () =>
    assert.equal(saved({ text: 'y '.repeat(KEPT_BODY_CHARS) }), 0))
})

describe('what a kept pass gives back', () => {
  const diff = parseDiff(added('a/f.ts', 10))
  const ask = { pass: 'trace' as const, same: 'p', model: null, effort: 'medium', tools: [] }
  const call = (path: string, over: Partial<ToolCall> = {}): ToolCall => ({
    tool: 'Read',
    path,
    offset: null,
    limit: null,
    ok: true,
    ...over,
  })

  /** Saves one pass with these calls, and takes it again for a commit that changed `changed`. */
  async function again(
    calls: ToolCall[],
    over: { changed?: string[]; spoil?: (body: string) => string } = {},
  ) {
    let row: KeptPassRow | null = null
    const keeper = (commit: string): PassKeeper =>
      createPassKeeper({
        settings: {
          version: '1',
          base: 'main',
          now: () => 0,
          find: () => row && { ...row, body: (over.spoil ?? String)(row.body) },
          save: (saved) => void (row = saved),
        },
        hash: () => 'h',
        commit,
        changedSince: async () => over.changed ?? [],
        roots: ['/checkout'],
        diff,
        inCommit: new Set(['a/f.ts']),
        approving: true,
      })
    const read = parseFindings(finding('a/f.ts'), diff, { pass: 'reviewer', lens: 'trace' })
    assert.ok(read.ok)
    keeper(sha(1)).save(ask, read.value, { toolCalls: calls, forbiddenRefused: 0 })
    return keeper(sha(2)).take(ask)
  }

  it('each call as it was: the lines asked for, a failed or unusable one, a lookup', async () => {
    const calls = [
      call('a/f.ts', { offset: 3, limit: 4 }),
      call('a/gone.ts', { ok: false }),
      call('a/odd.ts', { ok: null, invalidWindow: true }),
      call('a/long.ts', { shown: 620 }),
      call('a/past.ts', { shown: 0 }),
      call('a/cells.ts', { noLines: true }),
      { tool: 'git_log', path: null, offset: null, limit: null, ok: true, lookup: true as const },
    ]
    assert.deepEqual((await again(calls))?.toolCalls, calls)
  })

  it('nothing from a row whose count of lines is not one', async () => {
    const calls = [call('a/long.ts', { shown: 620, noLines: true })]
    assert.ok(await again(calls))
    for (const [was, is] of [
      ['"shown":620', '"shown":null'],
      ['"shown":620', '"shown":-1'],
      ['"noLines":true', '"noLines":false'],
    ] as const) {
      const spoil = (body: string): string => body.replace(was, is)
      assert.equal(await again(calls, { spoil }), null, is)
    }
  })

  it('the reads alone of a pass that also wrote a call to no tool', async () => {
    const reads = [call('a/f.ts')]
    const slip = { tool: 'json', path: null, offset: null, limit: null, ok: false, slip: true }
    assert.deepEqual((await again([...reads, slip as ToolCall]))?.toolCalls, reads)
  })

  it('nothing when a file it asked for and was not given has changed', async () => {
    const calls = [call('a/gone.ts', { ok: false })]
    assert.ok(await again(calls, { changed: ['b/f.ts'] }))
    assert.equal(await again(calls, { changed: ['a/gone.ts'] }), null)
  })

  it('nothing from a row whose findings the parser refuses', async () => {
    assert.ok(await again([]))
    const spoil = (body: string): string => body.replace('"major"', '"enormous"')
    assert.equal(await again([], { spoil }), null)
  })
})

describe('the base branch and a kept pass', () => {
  it('a pass kept against one base is not found when the review reads against another', async () => {
    const hashes: string[] = []
    for (const base of ['main', 'release']) {
      const keeper = createPassKeeper({
        settings: { version: '1', base, now: () => 0, find: () => null, save: () => undefined },
        hash: (text) => {
          hashes.push(text)
          return text
        },
        commit: sha(1),
        roots: ['/checkout'],
        diff: parseDiff(''),
        inCommit: new Set(),
        approving: true,
      })
      await keeper.take({
        pass: 'security',
        same: 'prompt',
        model: null,
        effort: 'high',
        tools: [],
      })
    }
    assert.equal(hashes.length, 2)
    assert.notEqual(hashes[0], hashes[1])
  })
})
