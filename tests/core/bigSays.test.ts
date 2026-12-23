import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import type { PanelOptions, PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { BIG_OPTIONS, WIDE, passOf, review } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'
import { HEAD, build } from '../publishStepRig.js'

const panelOf = (result: PanelReviewResult): PanelResult => {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}
const ran = (panel: PanelResult): string[] => panel.lenses.filter((l) => l.ran).map((l) => l.lens)
const isWeb = (prompt: string): boolean => /\+\+\+ b\/web\/b\.ts/.test(prompt)
const TWO: Sized[] = [
  ['api/a.ts', 1600, WIDE],
  ['web/b.ts', 1600, WIDE],
]
const MIXED: Sized[] = [...TWO, ['tests/a.test.ts', 5], ['tests/fixtures/d.json', 3]]
const DATA: Sized[] = [
  ['tests/fixtures/d.json', 2000, WIDE],
  ['tests/fixtures/e.json', 2000, WIDE],
]
const late: Answer = { over: { timedOut: true } }

/** The comment posted for a review of `files`, with approving on. */
export async function posted(
  files: readonly Sized[],
  reply?: (pass: string, prompt: string) => Answer,
  options: PanelOptions = BIG_OPTIONS,
) {
  const run = await review(files, options, reply)
  const panel = panelOf(run.result)
  assert.ok(run.result.ok)
  const t = build({
    publish: 'post',
    approve: true,
    outcome: { panel: { ...panel, head: HEAD }, diff: run.result.diff },
  })
  const step = await t.step()
  return { ...run, t, step, panel, body: (t.w.commented()[0] ?? t.w.approved()[0])?.body ?? '' }
}

describe('only what ran is named', () => {
  it('gives the lighter, skimmed and across passes names of their own', async () => {
    const { body, panel } = await posted(MIXED, (pass) =>
      pass === 'correctness' || pass === 'trace' ? late : {},
    )
    assert.deepEqual(
      ran(panel).filter((l) => l === 'correctness' || l === 'trace'),
      [],
    )
    assert.ok(ran(panel).includes('lighter') && ran(panel).includes('skimmed'))
    assert.match(body, /Lenses that ran: .*`tests and documents, lighter`/)
    assert.match(body, /`recorded data, samples`, `across the parts`/)
  })

  it('lists no lens for a pass that only ran over tests', async () => {
    const { panel } = await posted(MIXED, (pass) => (pass === 'correctness' ? late : {}))
    assert.ok(!ran(panel).includes('correctness'))
  })

  it('says read in part for a file whose correctness pass did not finish', async () => {
    const { panel } = await posted(TWO, (pass, prompt) =>
      pass === 'correctness' && isWeb(prompt) ? late : {},
    )
    assert.match(panel.big!.lines[0]!, /1 file read in full in 2 groups, 1 file read in part/)
    assert.deepEqual(panel.big!.inPart, ['web/b.ts'])
  })
})

describe('a large pull request of recorded data only', () => {
  it('ends in a Comment that says so, and runs no pass across', async () => {
    const { body, calls, t } = await posted(DATA)
    assert.deepEqual(
      calls.map((c) => passOf(c.prompt)),
      ['diagnosis', 'skimmed'],
    )
    assert.equal(t.w.commented().length, 1)
    assert.match(body, /only recorded data/)
    assert.doesNotMatch(body, /intent check|did not run any lens/)
  })

  it('posts the Comment also when the glance failed, and says nothing was looked at', async () => {
    const { body, panel, t } = await posted(DATA, (pass) => (pass === 'skimmed' ? late : {}))
    assert.equal(panel.big?.hold, 'big_nothing')
    assert.equal(t.w.commented().length, 1)
    assert.match(body, /Nothing of this large pull request was looked at\./)
    assert.doesNotMatch(body, /\b0 files|No blocking findings/)
  })
})

describe('the reason the owner is given', () => {
  it('is the large review’s own, not that the intent check did not run', async () => {
    const { step } = await posted(TWO, (pass) => (pass === 'intent' ? late : {}))
    const words = JSON.stringify(step.notification)
    assert.ok(words.includes(NOT_APPROVED_SENTENCES.big_pass_failed), words)
  })

  it('tells a file not opened from one opened only in part', async () => {
    const holdOf = async (reads: string[]): Promise<string | null | undefined> =>
      (
        await posted([['api/a.ts', 2500, WIDE.slice(40)], ...TWO.slice(1)], (pass, prompt) =>
          isWeb(prompt) || pass === 'across' ? {} : { reads },
        )
      ).panel.big?.hold
    assert.equal(await holdOf([]), 'big_unopened')
    assert.equal(await holdOf(['api/a.ts']), 'big_opened_part')
    assert.notEqual(NOT_APPROVED_SENTENCES.big_unopened, NOT_APPROVED_SENTENCES.big_opened_part)
  })
})

const many = (n: number, folder = (i: number) => `area${i}`): Sized[] =>
  Array.from({ length: n }, (_, i): Sized => [`${folder(i)}/f${i}.ts`, 1600, WIDE])

describe('what an author is told of a large pull request', () => {
  const ROOMY: PanelOptions = { ...BIG_OPTIONS, totalBudgetUsd: null }
  const costly = (pass: string): Answer => (pass === 'trace' ? { cost: 6 } : {})

  it('gives what was not reached by folder, at most 12 lines, and each part read in one line', async () => {
    const { body } = await posted(many(20), costly, ROOMY)
    assert.match(body, /Not read, because the money set by `big_review_budget_usd` ran out:/)
    assert.equal(body.match(/^- `area\d+\/`: 1 of 1 files not read$/gm)?.length, 12)
    assert.match(body, /^and 5 more folders$/m)
    assert.match(body, /^Read, part 1: `area0\/` 1 of 1\.$/m)
    assert.match(body, /^Read, part 3: /m)
    assert.doesNotMatch(body, /area0\/f0\.ts|Reviewed from the diff only: none|\b0 files/)
    assert.match(
      body,
      /Not approved because: this pull request is too large to read whole within the reviewer's limits\./,
    )
  })

  it('counts a folder’s files that were not read beside all of its files', async () => {
    const files = many(6, (i) => (i < 4 ? 'src/api' : 'src/web'))
    const { body } = await posted(files, costly, ROOMY)
    assert.match(body, /^- `src\/web\/`: 2 of 2 files not read$/m)
    assert.match(body, /^- `src\/api\/`: 1 of 4 files not read$/m)
  })

  it('says a part could not be read when that is why', async () => {
    const { body } = await posted(TWO, (pass, prompt) =>
      pass === 'correctness' && isWeb(prompt) ? late : {},
    )
    assert.match(
      body,
      /Not approved because: a part of this large pull request could not be read\./,
    )
  })

  it('says on a second review of the commit what it read that the first did not', async () => {
    const first = ['web/b.ts']
    const { body } = await posted(TWO, undefined, {
      ...BIG_OPTIONS,
      big: { ...BIG_OPTIONS.big!, first },
    })
    assert.match(
      body,
      /^A second review of this commit: it read what the last one did not reach: `web\/` 1 of 1\.$/m,
    )
  })
})
