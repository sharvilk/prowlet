// The plan of a big review kept for the next commit: files stay in the group they were in.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { bigFacts } from '../../src/core/bigFacts.js'
import { keptPlanOf, planBig, planFrom } from '../../src/core/bigPlan.js'
import type { BigPlan, Diagnosis } from '../../src/core/bigPlan.js'
import { WIDE, diffOfFiles } from '../bigRig.js'
import type { Sized } from '../bigRig.js'

const factsOf = (files: readonly Sized[]) =>
  bigFacts(
    diffOfFiles(files),
    files.map(([path]) => path),
  )

const diagnosisOf = (...groups: string[][]): Diagnosis => ({
  shape: 'parts',
  groups: groups.map((files, i) => ({ name: `group ${i + 1}`, files })),
  closer: [],
})

const pathsOf = (plan: BigPlan): string[][] => plan.groups.map((g) => g.files.map((f) => f.path))

/** The plan of `before`, kept, and the plan it gives for `after`. */
function replanned(before: readonly Sized[], after: readonly Sized[], diagnosis: Diagnosis) {
  const first = planBig(factsOf(before), diagnosis)
  const kept = JSON.stringify(keptPlanOf(first, diagnosis.closer, factsOf(before)))
  const again = planFrom(kept, factsOf(after))
  return { first, kept, again, plan: again === null ? null : planBig(factsOf(after), again) }
}

const HALF_AND_MORE = 1300

describe('a plan kept for the next commit', () => {
  it('gives the same plan for the same files, also with a file split between groups', () => {
    const files: Sized[] = [
      ['a/huge.ts', 3000, WIDE],
      ['b/f.ts', 20],
      ['c/f.ts', 20],
    ]
    const { first, plan } = replanned(
      files,
      files,
      diagnosisOf(['a/huge.ts'], ['b/f.ts'], ['c/f.ts']),
    )
    assert.deepEqual(plan, first)
  })

  it('does not join the neighbours of a group that a commit made small', () => {
    const before: Sized[] = [
      ['a/big.ts', 1600, WIDE],
      ['a/small.ts', 10],
      ['b/f.ts', 10],
      ['c/f.ts', 1600, WIDE],
    ]
    const after = before.filter(([path]) => path !== 'a/big.ts')
    const { first, plan } = replanned(
      before,
      after,
      diagnosisOf(['a/big.ts', 'a/small.ts'], ['b/f.ts'], ['c/f.ts']),
    )
    assert.deepEqual(pathsOf(first), [
      ['a/big.ts', 'a/small.ts'],
      ['b/f.ts', 'c/f.ts'],
    ])
    assert.deepEqual(plan && pathsOf(plan), [['a/small.ts'], ['b/f.ts', 'c/f.ts']])
  })

  it('does not fall back to folders when a commit makes the folders fewer than the groups', () => {
    const names = ['a/f.ts', 'b/f.ts', 'c/f.ts', 'd/f.ts']
    const before = names.map((path): Sized => [path, HALF_AND_MORE, WIDE])
    const after = before.map(([path], i): Sized => (i === 0 ? before[0]! : [path, 10]))
    const { plan } = replanned(before, after, diagnosisOf(...names.map((path) => [path])))
    assert.deepEqual(
      plan && pathsOf(plan),
      names.map((path) => [path]),
    )
    assert.equal(plan?.byFolder, false)
  })

  it('puts new files by folder after the groups it kept', () => {
    const before: Sized[] = [
      ['a/f.ts', 10],
      ['b/f.ts', 1600, WIDE],
      ['c/f.ts', 1600, WIDE],
    ]
    const { plan } = replanned(
      before,
      [...before, ['a/new.ts', 10]],
      diagnosisOf(['b/f.ts'], ['c/f.ts'], ['a/f.ts']),
    )
    assert.deepEqual(plan && pathsOf(plan), [['b/f.ts'], ['c/f.ts'], ['a/f.ts'], ['a/new.ts']])
  })

  it('stands with a quarter of the files new to it, and not with more', () => {
    const before: Sized[] = [
      ['a/f.ts', 10],
      ['b/f.ts', 10],
      ['c/f.ts', 10],
    ]
    const d = diagnosisOf(['a/f.ts'], ['b/f.ts'], ['c/f.ts'])
    assert.ok(replanned(before, [...before, ['d/f.ts', 10]], d).again)
    assert.equal(replanned(before, [...before, ['d/f.ts', 10], ['e/f.ts', 10]], d).again, null)
  })

  it('is no plan when none of its files is left, or when it cannot be read', () => {
    const before: Sized[] = [['a/f.ts', 10]]
    const d = diagnosisOf(['a/f.ts'])
    assert.equal(replanned(before, [], d).again, null)
    for (const text of ['no', '{}', '{"shape":"parts","byFolder":false,"closer":[],"seen":[]}']) {
      assert.equal(planFrom(text, factsOf(before)), null, text)
    }
  })
})
