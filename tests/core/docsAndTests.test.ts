import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { computeCoverage } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { READ_PASS_MAX_FILES, isDocOrTestFile, readTargets } from '../../src/core/docsAndTests.js'
import type { ChangedFile } from '../../src/core/publication-types.js'

const file = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  oldPath: null,
  changedLines: ['+x'],
  modes: ['100644'],
  ...over,
})

describe('isDocOrTestFile: the exact rules', () => {
  it('accepts ordinary documentation', () => {
    for (const path of [
      'README.md',
      'docs/guide.md',
      'docs/a/b/c.rst',
      'src/core/README.md',
      'notes.adoc',
      'CHANGELOG.md',
      'changes.txt',
      'Docs/Guide.MD',
    ]) {
      assert.ok(isDocOrTestFile(file(path)), path)
    }
  })

  it('accepts ordinary test files by name or by folder', () => {
    for (const path of [
      'src/a.test.ts',
      'src/a.spec.tsx',
      'pkg/mod_test.go',
      'tests/core/a.ts',
      'test/helper.py',
      'src/__tests__/a.js',
      'lib/a.spec.rb',
    ]) {
      assert.ok(isDocOrTestFile(file(path)), path)
    }
  })

  it('refuses ordinary source, and files with no listed extension', () => {
    for (const path of [
      'src/a.ts',
      'lib/main.go',
      'data.json',
      'notes.txt',
      'docs/diagram.png',
      'a.mdx',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
  })

  it('refuses a file that is sensitive, whatever its name looks like', () => {
    for (const path of [
      'AGENTS.md',
      'CLAUDE.md',
      'REVIEW.md',
      '.github/workflows/ci.yml',
      '.github/docs/guide.md',
      'CODEOWNERS',
      'docs/CODEOWNERS',
      'package.json',
      'infra/main.tf',
      'terraform/notes.md',
      'charts/app/templates/NOTES.md',
      'db/migrations/notes.md',
      'secrets/README.md',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
  })

  it('refuses a hidden folder, and a test file that runs when a build runs', () => {
    assert.ok(!isDocOrTestFile(file('.hidden/guide.md')))
    assert.ok(!isDocOrTestFile(file('tests/.setup/a.test.ts')))
    assert.ok(!isDocOrTestFile(file('tests/build.rs')))
    assert.ok(!isDocOrTestFile(file('tests/setup.py')))
  })

  it('refuses an executable file, a link, and a file whose mode is unknown', () => {
    assert.ok(!isDocOrTestFile(file('docs/guide.md', { modes: ['100755'] })))
    assert.ok(!isDocOrTestFile(file('docs/guide.md', { modes: ['120000'] })))
    assert.ok(!isDocOrTestFile(file('docs/guide.md', { modes: [null] })))
    assert.ok(!isDocOrTestFile(file('docs/guide.md', { modes: [] })))
    assert.ok(!isDocOrTestFile({ path: 'docs/guide.md', oldPath: null, changedLines: ['+x'] }))
  })

  it('judges both sides of a rename', () => {
    assert.ok(
      isDocOrTestFile(file('docs/new.md', { oldPath: 'docs/old.md', modes: ['100644', '100644'] })),
    )
    assert.ok(
      !isDocOrTestFile(file('docs/new.md', { oldPath: 'src/old.ts', modes: ['100644', '100644'] })),
    )
    assert.ok(
      !isDocOrTestFile(file('docs/new.md', { oldPath: 'AGENTS.md', modes: ['100644', '100644'] })),
    )
  })
})

describe('readTargets', () => {
  const diffOf = (paths: readonly string[]): string =>
    paths
      .map((path) =>
        [
          `diff --git a/${path} b/${path}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${path}`,
          '@@ -0,0 +1,2 @@',
          '+one',
          '+two',
          '',
        ].join('\n'),
      )
      .join('\n')

  /** The coverage when the files in `read` were opened and the rest were not. */
  function coverageOf(paths: readonly string[], read: readonly string[]) {
    return computeCoverage({
      changedPaths: paths,
      diff: parseDiff(diffOf(paths)),
      toolCalls: read.map((path) => ({
        tool: 'Read' as const,
        path: `/r/${path}`,
        offset: null,
        limit: null,
        ok: true,
      })),
      root: '/r',
      regularFiles: new Set(paths),
    })
  }
  const changed = (paths: readonly string[]): ChangedFile[] => paths.map((path) => file(path))

  it('lists the unread documents and tests, and only them', () => {
    const paths = ['src/a.ts', 'docs/g.md', 'tests/a.test.ts']
    assert.deepEqual(readTargets(coverageOf(paths, ['src/a.ts']), changed(paths)), [
      'docs/g.md',
      'tests/a.test.ts',
    ])
  })

  it('is null when nothing is unread', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    assert.equal(readTargets(coverageOf(paths, paths), changed(paths)), null)
  })

  it('is null when one unread file is ordinary source', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    assert.equal(readTargets(coverageOf(paths, []), changed(paths)), null)
  })

  it('is null when the change touches a sensitive file anywhere', () => {
    const paths = ['src/a.ts', 'docs/g.md', 'package.json']
    assert.equal(readTargets(coverageOf(paths, ['src/a.ts', 'package.json']), changed(paths)), null)
  })

  it('is null when the unread file is not in the changed list it was given', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    assert.equal(readTargets(coverageOf(paths, ['src/a.ts']), changed(['src/a.ts'])), null)
  })

  it('is null when an unread document is a binary no Read can cover, even at a regular mode', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    const coverage = computeCoverage({
      changedPaths: paths,
      diff: parseDiff(diffOf(paths)),
      toolCalls: [{ tool: 'Read', path: '/r/src/a.ts', offset: null, limit: null, ok: true }],
      root: '/r',
      regularFiles: new Set(paths),
      binaryByContent: new Set(['docs/g.md']),
    })
    assert.equal(coverage.required.find((f) => f.path === 'docs/g.md')?.unreadable, 'binary')
    assert.equal(readTargets(coverage, changed(paths)), null)
  })

  it('is null beyond the file limit and allowed at it', () => {
    const docs = Array.from({ length: READ_PASS_MAX_FILES + 1 }, (_, i) => `docs/d${i}.md`)
    assert.equal(readTargets(coverageOf(docs, []), changed(docs)), null)
    const some = docs.slice(0, READ_PASS_MAX_FILES)
    assert.equal(readTargets(coverageOf(some, []), changed(some))?.length, READ_PASS_MAX_FILES)
  })
})
