// The plan of a big review kept for the next commit: files stay in the group they were in.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { bigFacts } from '../../src/core/bigFacts.js'
import { keptPlanOf, lookedAt, planBig, planFrom } from '../../src/core/bigPlan.js'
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

  it('remembers the files a closer read was asked for, a test as code and data as its own group', () => {
    const files: Sized[] = [
      ['a/f.ts', 10],
      ['tests/a.test.ts', 10],
      ['tests/fixtures/one.json', 10],
    ]
    const asked = { ...diagnosisOf(['a/f.ts']), closer: files.slice(1).map(([path]) => path) }
    const { first, kept, plan } = replanned(files, files, asked)
    assert.deepEqual(plan, first)
    assert.equal(first.lighter.length + first.skimmed.length, 0)
    // the data is raised again from what was asked, never grouped as code
    const groups = (JSON.parse(kept) as { groups: { files: string[] }[] }).groups
    assert.ok(!groups.some((group) => group.files.includes('tests/fixtures/one.json')))
  })

  it('has not looked at a skimmed file whose diff has another length', () => {
    const recorded = (lines: number): Sized[] => [
      ['a/f.ts', 10],
      ['b/f.ts', 10],
      ['c/f.ts', 10],
      ['d/f.ts', 10],
      ['tests/fixtures/one.json', lines],
      ['tests/fixtures/two.json', lines],
    ]
    const files = factsOf(recorded(3))
    const kept = JSON.stringify(keptPlanOf(planBig(files, null), [], files))
    assert.deepEqual(planFrom(kept, files)?.settled?.unlooked, [])
    // a file that is no longer the last of the diff has not changed
    const followed = factsOf([...recorded(3), ['z/f.ts', 1]])
    assert.deepEqual(planFrom(kept, followed)?.settled?.unlooked, [])
    const grown = factsOf(recorded(40))
    const unlooked = planFrom(kept, grown)?.settled?.unlooked ?? []
    assert.equal(unlooked.length, 2)
    // once asked about, the new length is the one the plan was made with
    const asked = lookedAt(
      kept,
      [],
      grown.filter((file) => unlooked.includes(file.path)),
    )
    assert.deepEqual(planFrom(asked, grown)?.settled?.unlooked, [])
    assert.equal((JSON.parse(asked) as { seen: string[] }).seen.length, 6)
  })

  it('remembers that the groups are the folders', () => {
    const files: Sized[] = [['a/f.ts', 10]]
    const byFolders = planBig(factsOf(files), null)
    const kept = JSON.stringify(keptPlanOf(byFolders, [], factsOf(files)))
    const again = planFrom(kept, factsOf(files))
    assert.ok(again)
    assert.equal(planBig(factsOf(files), again).byFolder, true)
  })

  it('counts a file as new when it has not seen it, not when it has no group for it', () => {
    const files: Sized[] = [
      ['a/f.ts', 10],
      ['b/f.ts', 10],
    ]
    const kept = (seen: string[]): string =>
      JSON.stringify({
        shape: 'parts',
        byFolder: false,
        closer: [],
        groups: [{ name: 'a', files: ['a/f.ts'] }],
        seen,
      })
    assert.ok(planFrom(kept(['a/f.ts', 'b/f.ts']), factsOf(files)))
    assert.equal(planFrom(kept(['a/f.ts']), factsOf(files)), null)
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
