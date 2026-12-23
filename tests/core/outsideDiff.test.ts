import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseDiff } from '../../src/core/diffParse.js'
import { validateFindings } from '../../src/core/findings.js'
import { MAX_OUTSIDE_DIFF } from '../../src/core/outsideDiff.js'
import { FINDING_SHAPE } from '../../src/core/prompts.js'
import { SMALL_DIFF, rawFinding } from '../findingFixtures.js'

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
