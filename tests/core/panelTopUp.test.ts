import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { inconsistencies } from '../../src/core/panelResult.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { DEFAULT_BIG_MIN_FILES } from '../../src/core/reviewSettings.js'
import type { EarlierFinding } from '../../src/core/earlierFindings.js'
import type { Finding } from '../../src/core/findings.js'
import { TOPUP_BATCH_FILES, TOPUP_MAX_BATCHES, unrepeated } from '../../src/core/topUp.js'
import { lcg } from '../memoryRig.js'
import {
  diffOf,
  nameOf,
  namesOf,
  opening,
  openingAll,
  panelOf,
  requestFor,
  review,
} from '../topUpRig.js'
import type { Asked, Model, Turn } from '../topUpRig.js'

const sizes = (asked: Asked[][]): number[] => asked.map((batch) => batch.length)
const timesAsked = (asked: Asked[][]): Map<string, number> => {
  const times = new Map<string, number>()
  for (const { path } of asked.flat()) times.set(path, (times.get(path) ?? 0) + 1)
  return times
}
const unread = (panel: ReturnType<typeof panelOf>): number =>
  panel.coverage.filesNotRead.length + panel.coverage.filesPartial.length
const finding = (title: string, severity: string, path = nameOf(1)) => ({
  id: 'f1',
  severity,
  category: 'correctness',
  path,
  line: 2,
  title,
  body: 'a body',
})

describe('the top-up reads in batches until the files are read', () => {
  it('asks for at most 8 files a pass and covers 44 files opened whole', async () => {
    const { result, seen } = await review(namesOf(44), openingAll)
    assert.deepEqual(sizes(seen.asked), [8, 8, 8, 8, 8, 4])
    assert.equal(unread(panelOf(result)), 0)
  })

  it('has passes for every file of the largest ordinary review, with some left to ask again', async () => {
    const files = DEFAULT_BIG_MIN_FILES - 1
    const { result, seen } = await review(namesOf(files), openingAll)
    assert.equal(seen.asked.length, 13)
    assert.equal(unread(panelOf(result)), 0)
    assert.equal(TOPUP_MAX_BATCHES, 16)
  })

  it('asks a second time for what a batch left unread, and no third time (1 of 44)', async () => {
    const { result, seen } = await review(namesOf(44), opening(1), { options: { topup: 'always' } })
    assert.equal(seen.asked.length, 11)
    assert.ok([...timesAsked(seen.asked).values()].every((times) => times <= 2))
    assert.equal(panelOf(result).coverage.filesCovered.length, 11)
    assert.equal(unread(panelOf(result)), 33)
  })

  it('runs no more than its fixed number of passes', async () => {
    const { seen } = await review(namesOf(99), opening(1), { options: { topup: 'always' } })
    assert.equal(seen.asked.length, TOPUP_MAX_BATCHES)
  })

  it('gets further with a model that opens 4 of each list (29 files)', async () => {
    const { result, seen } = await review(namesOf(29), opening(4), { options: { topup: 'always' } })
    assert.deepEqual(sizes(seen.asked), [8, 8, 8, 5, 8, 5])
    assert.equal(panelOf(result).coverage.filesCovered.length, 24)
  })

  it('stops after two asks of every file when nothing is ever opened', async () => {
    const { result, seen } = await review(namesOf(12), () => ({}), { options: { topup: 'always' } })
    assert.deepEqual(sizes(seen.asked), [8, 4, 8, 4])
    assert.equal(unread(panelOf(result)), 12)
    const verdict = panelVerdict(panelOf(result))
    assert.ok(verdict.ok)
    assert.equal(verdict.verdict.lensesRan.filter((lens) => lens === 'top-up').length, 1)
  })

  it('names the missing line ranges in the second list', async () => {
    const paths = namesOf(2)
    const { result, seen } = await review(
      paths,
      (asked, call) => ({
        reads: asked.map(({ path }) => (call === 0 ? { path, limit: 10 } : { path })),
      }),
      { request: requestFor(paths, diffOf(paths, 2)) },
    )
    assert.deepEqual(seen.asked[1], [
      { path: nameOf(1), unreadHunks: ['101-103'] },
      { path: nameOf(2), unreadHunks: ['101-103'] },
    ])
    assert.equal(seen.asked.length, 2)
    assert.equal(unread(panelOf(result)), 0)
  })

  it('counts nothing twice when the same file is opened again and again', async () => {
    const { result, seen } = await review(namesOf(10), () => ({
      reads: Array.from({ length: 20 }, () => ({ path: nameOf(1) })),
    }))
    assert.ok(seen.asked.length <= 4)
    assert.equal(panelOf(result).coverage.filesCovered.length, 1)
  })

  it('counts files it was not asked for, and asks no more once they are read', async () => {
    const paths = namesOf(30)
    const { result, seen } = await review(paths, () => ({ reads: paths.map((path) => ({ path })) }))
    assert.equal(seen.asked.length, 1)
    assert.equal(unread(panelOf(result)), 0)
  })

  it('opens code before tests and documents, and the larger reading first', async () => {
    const paths = ['docs/a.md', 'src/x.test.ts', 'src/small.ts', 'src/large.ts']
    const diff = [
      diffOf(['docs/a.md'], 1, 50),
      diffOf(['src/x.test.ts'], 1, 40),
      diffOf(['src/small.ts'], 1, 2),
      diffOf(['src/large.ts'], 1, 30),
    ].join('')
    const { seen } = await review(paths, openingAll, { request: requestFor(paths, diff) })
    assert.deepEqual(
      seen.asked[0]?.map((t) => t.path),
      ['src/large.ts', 'src/small.ts', 'docs/a.md', 'src/x.test.ts'],
    )
  })

  it('records one top-up lens, a pass for every batch and one usage entry for each', async () => {
    const { result } = await review(namesOf(20), openingAll)
    const panel = panelOf(result)
    assert.equal(panel.lenses.filter((lens) => lens.lens === 'top-up').length, 1)
    assert.deepEqual(panel.lenses.at(-1), {
      lens: 'top-up',
      ran: true,
      findings: 0,
      costUsd: 0.30000000000000004,
      readCalls: 20,
    })
    assert.equal(panel.passRecords.filter((r) => r.pass === 'top-up').length, 3)
    assert.equal(result.passUsage?.filter((p) => p.pass === 'top-up').length, 3)
    assert.deepEqual(inconsistencies(panel), [])
  })

  it('gives every batch the top-up time limit', async () => {
    const { seen } = await review(namesOf(20), openingAll, {
      options: { topupTimeoutMs: 123_000 },
    })
    assert.deepEqual(seen.timeouts, [123_000, 123_000, 123_000])
  })
})

describe('the top-up stops when nothing more can be gained', () => {
  const major: Model = (asked, call) => ({
    reads: asked.map(({ path }) => ({ path })),
    ...(call === 1 ? { findings: [finding('a bug', 'major', asked[0]?.path)] } : {}),
  })

  it('stops after a batch whose finding surely holds', async () => {
    const { result, seen } = await review(namesOf(44), major)
    assert.equal(seen.asked.length, 2)
    assert.equal(panelOf(result).blocking.length, 1)
  })

  it('goes on past such a finding with topup "always"', async () => {
    const { result, seen } = await review(namesOf(44), major, { options: { topup: 'always' } })
    assert.equal(seen.asked.length, 6)
    assert.equal(panelOf(result).blocking.length, 1)
  })

  it('counts the same problem from two batches once', async () => {
    const same: Model = (asked) => ({
      reads: asked.map(({ path }) => ({ path })),
      findings: [finding('the same bug', 'minor')],
    })
    const { result, seen } = await review(namesOf(20), same)
    assert.equal(seen.asked.length, 3)
    const panel = panelOf(result)
    assert.equal(panel.blocking.length, 1)
    const record = panel.lenses.find((lens) => lens.lens === 'top-up')
    assert.equal(record?.ran === true ? record.findings : null, 1)
  })

  it('keeps a second problem of the same title on overlapping lines', () => {
    const one = (line: number | null, endLine: number | null, body: string): Finding =>
      ({ ...finding('a bug', 'minor'), line, endLine, body }) as unknown as Finding
    const earlier = [one(2, 4, 'the first')]
    const kept = (next: Finding): number => unrepeated([next], earlier).length
    assert.equal(kept(one(3, 5, 'another')), 1)
    assert.equal(kept(one(2, 4, 'reworded')), 0, 'the same lines')
    assert.equal(kept(one(3, 5, 'the first')), 0, 'the same words')
    assert.equal(kept(one(9, 9, 'the first')), 1, 'the same words elsewhere')
    const general = [one(null, null, 'the first')]
    assert.equal(unrepeated([one(null, null, 'another')], general).length, 1)
    assert.equal(unrepeated([one(null, null, 'the first')], general).length, 0)
  })

  it('runs no pass when its passes cannot hold every unread file', async () => {
    const room = TOPUP_MAX_BATCHES * TOPUP_BATCH_FILES
    const { result, seen } = await review(namesOf(room + 1), openingAll)
    assert.equal(seen.asked.length, 0)
    assert.equal(unread(panelOf(result)), room + 1)
    assert.ok(!panelOf(result).lenses.some((lens) => lens.lens === 'top-up'))
    const fits = await review(namesOf(room), openingAll)
    assert.equal(fits.seen.asked.length, TOPUP_MAX_BATCHES)
    const always = await review(namesOf(room + 1), openingAll, { options: { topup: 'always' } })
    assert.equal(always.seen.asked.length, TOPUP_MAX_BATCHES)
  })

  it('leaves room for the documents the reading pass can still open', async () => {
    const docs = Array.from({ length: 8 }, (_, i) => `docs/d${i}.md`)
    const paths = [...namesOf(TOPUP_MAX_BATCHES * TOPUP_BATCH_FILES), ...docs]
    const { result, seen } = await review(paths, openingAll, {
      reading: (listed) => ({ reads: listed.map((path) => ({ path })) }),
    })
    assert.equal(seen.asked.length, TOPUP_MAX_BATCHES)
    assert.equal(unread(panelOf(result)), 0)
  })

  it('stops once the passes left cannot hold what is unread', async () => {
    const { seen } = await review(namesOf(99), opening(4))
    assert.equal(seen.asked.length, 8)
  })

  it('stops once a file asked for twice is still unread', async () => {
    const never: Model = (asked) => ({
      reads: asked.filter(({ path }) => path !== nameOf(1)).map(({ path }) => ({ path })),
    })
    const { result, seen } = await review(namesOf(20), never)
    assert.deepEqual(sizes(seen.asked), [8, 8, 4, 1])
    assert.equal(unread(panelOf(result)), 1)
    const nothing = await review(namesOf(20), () => ({}))
    assert.deepEqual(sizes(nothing.seen.asked), [8, 8, 4, 8])
  })

  it('stops after a refused forbidden tool', async () => {
    const { seen } = await review(namesOf(20), (asked) => ({
      reads: asked.map(({ path }) => ({ path })),
      fail: 'refused',
    }))
    assert.equal(seen.asked.length, 1)
  })

  it('opens nothing more once the pull request merged', async () => {
    let calls = 0
    const { seen } = await review(namesOf(20), openingAll, {
      options: { pullEnded: async () => (calls++ > 3 ? 'merged' : null) },
    })
    assert.ok(seen.asked.length < 3, String(seen.asked.length))
  })

  it('asks again for the files of a batch that failed', async () => {
    for (const fail of ['timeout', 'garbage'] as const) {
      const { result, seen } = await review(namesOf(20), (asked, call) => ({
        reads: asked.map(({ path }) => ({ path })),
        ...(call === 0 ? { fail } : {}),
      }))
      assert.deepEqual(sizes(seen.asked), [8, 8, 4, 8], fail)
      assert.equal(unread(panelOf(result)), 0, fail)
      const record = panelOf(result).lenses.find((lens) => lens.lens === 'top-up')
      assert.equal(record?.ran, true, fail)
    }
  })

  it('names a failed list on the lens record, with what it cost', async () => {
    const { result } = await review(namesOf(20), (asked, call) => ({
      reads: asked.map(({ path }) => ({ path })),
      cost: 0.1,
      ...(call === 0 ? { fail: 'garbage' } : {}),
    }))
    const panel = panelOf(result)
    const record = panel.lenses.find((lens) => lens.lens === 'top-up')
    assert.ok(record?.ran === true)
    assert.equal(record.unfinished, 1)
    // four lists, the failed one among them
    assert.equal(Math.round(record.costUsd * 100), 40)
    const verdict = panelVerdict(panel)
    assert.ok(verdict.ok)
    assert.equal(verdict.verdict.unfinishedLists, 1)
  })

  it('gives up after two batches in a row fail', async () => {
    const { result, seen } = await review(namesOf(44), () => ({ fail: 'timeout' }))
    assert.equal(seen.asked.length, 2)
    assert.deepEqual(panelOf(result).lenses.at(-1), {
      lens: 'top-up',
      ran: false,
      why: 'did not finish',
    })
  })

  it('stops at a batch that runs out of money', async () => {
    const { seen } = await review(namesOf(44), () => ({ fail: 'budget' }), {
      options: { totalBudgetUsd: 10 },
    })
    assert.equal(seen.asked.length, 1)
  })

  it('stops when the review has spent its money', async () => {
    const { result, seen } = await review(
      namesOf(44),
      (asked) => ({ reads: asked.map(({ path }) => ({ path })), cost: 3 }),
      { options: { totalBudgetUsd: 5 } },
    )
    // after the first, 1.10 is left: less than what the checks may need
    assert.equal(seen.asked.length, 1)
    assert.equal(unread(panelOf(result)), 36)
  })

  it('shares what is left between the batches still to run', async () => {
    const { seen } = await review(namesOf(20), openingAll, {
      options: { totalBudgetUsd: 10 },
    })
    const first = seen.budgets[0] ?? 0
    // the lenses cost 0.30; three batches of weight 1, the cross-examination 1.5 and the verifier 2
    assert.equal(first, Math.round((9.7 / 6.5) * 100) / 100)
  })

  it('gives a list no less than what one pass needs while the money allows', async () => {
    const budgets = async (totalUsd: number) =>
      (await review(namesOf(99), openingAll, { options: { totalBudgetUsd: totalUsd } })).seen
        .budgets
    // the lenses cost 0.30: 3.00 is left for 13 lists, the cross-examination (1.5) and the verifier (2)
    assert.equal((await budgets(3.3))[0], Math.round((3 / 11.5) * 100) / 100)
    // too little for that: one list's share of what is left, and the checks keep theirs
    assert.equal((await budgets(1.2))[0], Math.round((0.9 / 4.5) * 100) / 100)
  })

  it('ends the review on a usage limit, a stop or a tool that was not refused', async () => {
    for (const [fail, kind] of [
      ['usage', 'usage-limit'],
      ['abort', 'aborted'],
      ['breach', 'forbidden-tool'],
    ] as const) {
      const { result, seen } = await review(namesOf(20), (asked, call) => ({
        reads: asked.map(({ path }) => ({ path })),
        ...(call === 1 ? { fail } : {}),
      }))
      assert.ok(!result.ok, fail)
      assert.equal(result.stage, 'top-up')
      assert.equal(result.failure.kind, kind)
      assert.equal(seen.asked.length, 2)
    }
  })
})

describe('the top-up, whatever the model does', () => {
  it('ends within its passes, counts only what a Read proved and never passes an unread file', async () => {
    const rng = lcg(11)
    const pick = (n: number): number => Math.min(n - 1, Math.floor(rng.next() * n))
    for (let run = 0; run < 150; run++) {
      const paths = namesOf(1 + pick(90))
      const hunks = 1 + pick(2)
      const diff = diffOf(paths, hunks)
      const opened = new Map<string, Set<number>>()
      const fails = pick(3) === 0
      const model: Model = (asked) => {
        const reads = Array.from({ length: pick(10) }, () => {
          const path = pick(4) === 0 ? paths[pick(paths.length)] : asked[pick(asked.length)]?.path
          const partial = pick(3) === 0
          return { path: path ?? nameOf(1), ...(partial ? { limit: 10 } : {}) }
        })
        const turn: Turn = { reads }
        if (fails && pick(4) === 0) turn.fail = pick(2) === 0 ? 'timeout' : 'garbage'
        else {
          for (const read of reads) {
            const lines = opened.get(read.path) ?? new Set<number>()
            for (let h = 0; h < hunks; h++) if (read.limit === undefined || h === 0) lines.add(h)
            opened.set(read.path, lines)
          }
        }
        return turn
      }
      const { result, seen } = await review(paths, model, { request: requestFor(paths, diff) })
      const panel = panelOf(result)
      const label = `run ${run}, ${paths.length} files`
      assert.ok(seen.asked.length <= TOPUP_MAX_BATCHES, label)
      assert.ok(
        seen.asked.every((batch) => batch.length >= 1 && batch.length <= 8),
        label,
      )
      assert.ok(
        [...timesAsked(seen.asked).values()].every((times) => times <= 2),
        label,
      )
      const proved = paths.filter((path) => (opened.get(path)?.size ?? 0) === hunks)
      assert.deepEqual([...panel.coverage.filesCovered].sort(), proved, label)
      assert.equal(unread(panel), paths.length - proved.length, label)
    }
  })
})

describe('the reading pass asks a second time', () => {
  const paths = ['src/a.ts', 'docs/a.md', 'docs/b.md']
  const onlyCode = { lensReads: [{ path: 'src/a.ts' }], options: { topup: 'never' as const } }
  const first = (listed: string[]): Turn => ({
    reads: listed.slice(0, 1).map((path) => ({ path })),
  })

  it('lists what the first try left unread, and only that', async () => {
    const { result, seen } = await review(paths, openingAll, { ...onlyCode, reading: first })
    assert.deepEqual(seen.reading, [['docs/a.md', 'docs/b.md'], ['docs/b.md']])
    const panel = panelOf(result)
    assert.equal(unread(panel), 0)
    assert.deepEqual(panel.openedNotReviewed, ['docs/a.md', 'docs/b.md'])
  })

  it('stops after the second try', async () => {
    const { result, seen } = await review(paths, openingAll, onlyCode)
    assert.equal(seen.reading.length, 2)
    assert.equal(unread(panelOf(result)), 2)
  })

  it('runs once when the first try opens everything', async () => {
    const { seen } = await review(paths, openingAll, {
      ...onlyCode,
      reading: (listed) => ({ reads: listed.map((path) => ({ path })) }),
    })
    assert.equal(seen.reading.length, 1)
  })

  it('tries again after a failure, but not after one that ran out of money or made a refused call', async () => {
    for (const [fail, tries] of [
      ['timeout', 2],
      ['budget', 1],
      ['refused', 1],
    ] as const) {
      const { seen } = await review(paths, openingAll, {
        ...onlyCode,
        reading: () => ({ fail }),
      })
      assert.equal(seen.reading.length, tries, fail)
    }
  })

  it('does not try again once the money is spent', async () => {
    const { seen } = await review(paths, openingAll, {
      ...onlyCode,
      options: { topup: 'never', totalBudgetUsd: 1 },
      reading: () => ({ cost: 2 }),
    })
    assert.equal(seen.reading.length, 1)
  })
})

describe('the lists leave the checks their money', () => {
  const minor = [finding('a small thing', 'minor')]

  it('starts no list after the first once the checks would be left too little', async () => {
    for (const totalBudgetUsd of [3, 3.25, 3.5]) {
      const { result } = await review(namesOf(99), openingAll, {
        lensFindings: minor,
        options: { totalBudgetUsd, lensesDisagree: 'tiebreak' },
        // the three lenses leave half of each budget
        prices: { lens: totalBudgetUsd / 6, list: 0.1, cross: 0.18, verifier: 0.37 },
      })
      assert.ok(result.ok, `budget ${totalBudgetUsd}`)
    }
  })

  it('never ends for its budget a review that one list would have left to finish', async () => {
    const rng = lcg(29)
    const between = (least: number, most: number): number =>
      Math.round((least + rng.next() * (most - least)) * 100) / 100
    let compared = 0
    for (let run = 0; run < 400; run++) {
      const paths = namesOf(1 + Math.floor(rng.next() * 99))
      // mostly small budgets, where one list more or less decides
      const totalBudgetUsd = between(1, rng.next() < 0.7 ? 6 : 30)
      const rig = {
        lensFindings: minor,
        options: {
          lensesDisagree: 'tiebreak' as const,
          totalBudgetUsd,
          topup: rng.next() < 0.5 ? ('always' as const) : ('for_approval' as const),
        },
        // 19 of 20 cross-examinations and verifiers measured cost no more than the most of these
        prices: {
          // a lens fits its share of the budget up to about this
          lens: between(0.05, Math.max(0.05, totalBudgetUsd * 0.17)),
          list: between(0.02, 0.6),
          cross: between(0.05, 0.56),
          verifier: between(0.1, 0.51),
        },
      }
      // one list that opens every file, as a single top-up pass would
      const one = await review(paths, () => ({ reads: paths.map((path) => ({ path })) }), rig)
      if (!one.result.ok) continue
      compared++
      const many = await review(paths, openingAll, rig)
      assert.ok(
        many.result.ok,
        `run ${run}: ${paths.length} files, ${JSON.stringify(rig)} ${JSON.stringify(many.result)}`,
      )
    }
    assert.ok(compared > 200, String(compared))
  })

  it('leaves the check of earlier findings what one list would have, or what it needs', async () => {
    const earlier: EarlierFinding[] = [
      {
        id: 'E1',
        key: 'k',
        severity: 'major',
        category: 'correctness',
        path: nameOf(1),
        title: 'the total is wrong',
        body: 'it skips a row',
        lens: 'correctness',
        claim: false,
        verified: true,
        kind: 'blocking',
        deletedBefore: false,
      },
    ]
    const paths = namesOf(99)
    let several = 0
    for (let totalBudgetUsd = 2; totalBudgetUsd <= 10; totalBudgetUsd += 0.5) {
      const rig = {
        lensFindings: minor,
        options: {
          totalBudgetUsd,
          earlier,
          topup: 'always' as const,
          lensesDisagree: 'tiebreak' as const,
        },
        prices: { lens: totalBudgetUsd / 10, list: 0.2, cross: 0.14, verifier: 0.18 },
      }
      const one = await review(paths, () => ({ reads: paths.map((path) => ({ path })) }), rig)
      const many = await review(paths, openingAll, rig)
      several += many.seen.asked.length > 1 ? 1 : 0
      // 9 in 10 follow-up checks measured cost no more than 0.50
      const least = Math.min(one.seen.followups[0] ?? 0, 0.5)
      const given = many.seen.followups[0] ?? 0
      assert.ok(given >= least, `budget ${totalBudgetUsd}: given ${given}, not ${least}`)
    }
    assert.ok(several > 5, String(several))
  })
})
