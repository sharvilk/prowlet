import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { bigFacts, isBig, numstatTotals } from '../../src/core/bigFacts.js'
import { GROUP_FILES, parseDiagnosis, planBig } from '../../src/core/bigPlan.js'
import { added, diffOfFiles } from '../bigRig.js'

const levelOf = (path: string, text = 'x'): string => {
  const [file] = bigFacts(added(path, 3, text), [path])
  return `${file!.kind} ${file!.level}`
}

describe('how closely a file of a big pull request is read', () => {
  it('reads source, configuration and anything on the risk list in full', () => {
    assert.equal(levelOf('src/a.ts'), 'source full')
    assert.equal(levelOf('.github/workflows/ci.yml'), 'sensitive full')
    assert.equal(levelOf('package.json'), 'sensitive full')
    assert.equal(levelOf('tests/fixtures/package.json'), 'sensitive full')
    assert.equal(levelOf('tests/tsconfig.json'), 'source full')
    assert.equal(levelOf('config/settings.json'), 'source full')
  })

  it('reads tests and documents lightly', () => {
    assert.equal(levelOf('tests/a.test.ts'), 'test lighter')
    assert.equal(levelOf('docs/guide.md'), 'document lighter')
  })

  it('takes the closer level of the two sides of a rename, and reads an executable in full', () => {
    const renamed = [
      'diff --git a/src/a.ts b/tests/fixtures/a.json',
      'similarity index 90%',
      'rename from src/a.ts',
      'rename to tests/fixtures/a.json',
      '',
    ].join('\n')
    assert.equal(bigFacts(renamed, ['tests/fixtures/a.json'])[0]!.level, 'full')
    const executable = added('tests/fixtures/run.json', 2).replace('100644', '100755')
    assert.equal(bigFacts(executable, ['tests/fixtures/run.json'])[0]!.level, 'full')
  })
})

describe('the bar', () => {
  const bar = { minLines: 3000, minFiles: 100 }
  it('is met at either size and not one under', () => {
    assert.equal(isBig(diffOfFiles([['a.ts', 2999]]), 99, bar), false)
    assert.equal(isBig(diffOfFiles([['a.ts', 3000]]), 1, bar), true)
    assert.equal(isBig(diffOfFiles([['a.ts', 1]]), 100, bar), true)
  })
  it('is off for a side set to nothing, and altogether when both are', () => {
    assert.equal(isBig(diffOfFiles([['a.ts', 9000]]), 1, { minLines: null, minFiles: 100 }), false)
    assert.equal(
      isBig(diffOfFiles([['a.ts', 9000]]), 500, { minLines: null, minFiles: null }),
      false,
    )
  })
  it('counts a numstat listing', () => {
    assert.deepEqual(numstatTotals('3\t1\ta\0-\t-\tb.png\0'), { lines: 4, files: 2 })
  })
})

describe('the plan', () => {
  const paths = ['src/a.ts', 'src/b.ts', 'lib/c.ts', 'tests/a.test.ts', 'tests/fixtures/d.json']
  const facts = bigFacts(diffOfFiles(paths.map((p) => [p, 2])), paths)
  const inGroups = (answer: string): string[] =>
    planBig(facts, parseDiagnosis(answer)).groups.flatMap((g) => g.files.map((f) => f.path))

  it('puts every full file in exactly one group, whatever the diagnosis forgets, repeats or invents', () => {
    const answer = JSON.stringify({
      shape: 'parts',
      groups: [
        { name: 'one', files: ['src/a.ts', 'src/a.ts', 'src/nowhere.ts'] },
        { name: 'two', files: ['src/a.ts', 'tests/a.test.ts'] },
      ],
      closer: ['nowhere'],
    })
    assert.deepEqual(inGroups(answer).sort(), ['lib/c.ts', 'src/a.ts', 'src/b.ts'])
  })

  it('never lowers a level: a request to skim source does nothing, a closer read is granted', () => {
    const plan = planBig(
      facts,
      parseDiagnosis(
        JSON.stringify({
          groups: [],
          skim: ['src/a.ts'],
          lighter: ['src/a.ts'],
          closer: ['tests/fixtures/d.json'],
        }),
      ),
    )
    const full = plan.groups.flatMap((g) => g.files.map((f) => f.path))
    assert.ok(full.includes('src/a.ts'))
    assert.ok(full.includes('tests/fixtures/d.json'))
    assert.deepEqual(plan.skimmed, [])
  })

  it('groups by folder when the answer is nonsense', () => {
    assert.equal(parseDiagnosis('I cannot say'), null)
    assert.equal(parseDiagnosis('{"groups":"all"}'), null)
    assert.deepEqual(inGroups('nonsense').sort(), ['lib/c.ts', 'src/a.ts', 'src/b.ts'])
  })

  it('splits a group too large for one pass, and reads a group with a risk file first', () => {
    const many = Array.from({ length: GROUP_FILES + 1 }, (_, i) => `src/f${i}.ts`)
    const all = [...many, 'package.json']
    const files = bigFacts(diffOfFiles(all.map((p) => [p, 1])), all)
    const plan = planBig(
      files,
      parseDiagnosis(
        JSON.stringify({
          groups: [
            { name: 'code', files: many },
            { name: 'deps', files: ['package.json'] },
          ],
        }),
      ),
    )
    assert.deepEqual(
      plan.groups.map((g) => [g.name, g.files.length]),
      [
        ['code (2), deps', 2],
        ['code (1)', GROUP_FILES],
      ],
    )
  })
})
