import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { computeCoverage } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import {
  READ_PASS_MAX_FILES,
  isDocOrTestFile,
  readPassTakes,
  readTargets,
} from '../../src/core/docsAndTests.js'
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
      'tests/a.test.ts',
      'tests/test_parser.py',
      'pkg/a_test.py',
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

  it('refuses product code that only sits in a folder called test or tests', () => {
    for (const path of [
      'pages/test/index.tsx',
      'app/test/page.tsx',
      'src/routes/test/+page.svelte',
      'pkg/test/fake.go',
      'internal/tests/server.go',
      'scripts/test/deploy.py',
      'node_modules/foo/test/x.js',
      'vendor/test/a.js',
      'tests/helper.py',
      'src/__tests__/a.js',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
  })

  it('refuses a test-named file in a language where the name keeps nothing out of the product', () => {
    for (const path of [
      'lib/my_app/worker_test.ex',
      'lib/importer_test.rb',
      'public/upload_test.php',
      'Sources/MyLib/Parser_test.swift',
      'src/main/java/com/acme/Util_test.java',
      'src/a.spec.rb',
      'src/a.test.py',
      'src/main_test.js',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
  })

  it('refuses a test file under a folder a framework loads whole', () => {
    for (const path of [
      'commands/ping.test.js',
      'plugins/auth.test.ts',
      'api/health.test.ts',
      'netlify/functions/hello.test.js',
      'public/a.test.js',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
  })

  it('refuses a rename that changes folder, and accepts one that stays', () => {
    const renamed = (to: string, from: string) =>
      file(to, { oldPath: from, modes: ['100644', '100644'] })
    assert.ok(!isDocOrTestFile(renamed('commands/ping.test.js', 'tests/commands/ping.test.js')))
    assert.ok(!isDocOrTestFile(renamed('docs/b.md', 'notes/b.md')))
    assert.ok(isDocOrTestFile(renamed('docs/b.md', 'docs/a.md')))
  })

  it('refuses a test file under a folder of product code or tooling', () => {
    for (const folder of ['node_modules', 'vendor', 'pages', 'app', 'routes', 'scripts', 'bin']) {
      assert.ok(!isDocOrTestFile(file(`${folder}/a.test.tsx`)), folder)
    }
  })

  it('refuses a path with a backslash, which is a file name on POSIX', () => {
    assert.ok(!isDocOrTestFile(file('tests\\x.test.ts')))
    assert.ok(!isDocOrTestFile(file('docs\\guide.md')))
  })

  it('refuses markdown that tools load as instructions', () => {
    for (const path of [
      'commands/deploy.md',
      'agents/reviewer.md',
      'rules/style.md',
      'src/prompts/system.md',
      'skills/x.md',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
    assert.ok(isDocOrTestFile(file('docs/guide.md')))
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
      'CONVENTIONS.md',
      'conventions.md',
      'docs/Conventions.MD',
      'memory-bank/projectbrief.md',
      'Memory-Bank/activeContext.md',
      'packages/x/memory-bank/progress.md',
      '.cline/rules/style.md',
      'cline_docs/projectbrief.md',
      'packages/x/Cline_Docs/progress.md',
      '.agents/skills/x/SKILL.md',
      'packages/x/.agents/skills/y/notes.md',
      '.aider.model.settings.yml',
    ]) {
      assert.ok(!isDocOrTestFile(file(path)), path)
    }
    for (const path of [
      'docs/memory-bank-guide.md',
      'docs/conventions-guide.md',
      'docs/my-memory-bank/x.md',
      'docs/cline_docs-guide.md',
      'docs/my-cline_docs/x.md',
    ]) {
      assert.ok(isDocOrTestFile(file(path)), path)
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
  /** Plain text for every document in the list. */
  const plain = (paths: readonly string[]): Map<string, string | null> =>
    new Map(paths.map((path) => [path, 'Some words.\n']))

  it('lists the unread documents and tests, and only them', () => {
    const paths = ['src/a.ts', 'docs/g.md', 'tests/a.test.ts']
    assert.deepEqual(readTargets(coverageOf(paths, ['src/a.ts']), changed(paths), plain(paths)), [
      'docs/g.md',
      'tests/a.test.ts',
    ])
  })

  it('is null when nothing is unread', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    assert.equal(readTargets(coverageOf(paths, paths), changed(paths), plain(paths)), null)
  })

  it('is null when one unread file is ordinary source', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    assert.equal(readTargets(coverageOf(paths, []), changed(paths), plain(paths)), null)
  })

  it('is null when the change touches a sensitive file anywhere', () => {
    const paths = ['src/a.ts', 'docs/g.md', 'package.json']
    assert.equal(
      readTargets(coverageOf(paths, ['src/a.ts', 'package.json']), changed(paths), plain(paths)),
      null,
    )
  })

  it('is null when the unread file is not in the changed list it was given', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    assert.equal(
      readTargets(coverageOf(paths, ['src/a.ts']), changed(['src/a.ts']), plain(paths)),
      null,
    )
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
    assert.equal(readTargets(coverage, changed(paths), plain(paths)), null)
  })

  it('is null when a document has a line a site generator would run, or its text could not be read', () => {
    const paths = ['src/a.ts', 'docs/g.md']
    const coverage = coverageOf(paths, ['src/a.ts'])
    const withText = (text: string | null) => new Map([['docs/g.md', text]])
    assert.deepEqual(readTargets(coverage, changed(paths), withText('Words.\n')), ['docs/g.md'])
    for (const text of [
      'import Tabs from "@theme/Tabs"\n',
      'Words.\nexport const a = 1\n',
      '<script setup>\n</script>\n',
      'Words.\nimport\tX from "y"\n',
      'import{X} from "y"\n',
      'Words.\nexport{ a }\n',
      'Words.\nexport* from "y"\n',
      '\uFEFFimport X from "y"\n',
      '  import X from "y"\n',
      '\timport X from "y"\n',
      '  <script>\n',
      null,
    ]) {
      assert.equal(readTargets(coverage, changed(paths), withText(text)), null, String(text))
    }
    assert.equal(readTargets(coverage, changed(paths)), null, 'no text given')
    for (const text of [
      'Important: read this.\n',
      'exports are listed below.\n',
      'import: what it means.\n',
      'export-ready notes.\n',
      'We import data. We export it too.\n',
      '\uFEFFPlain words.\n',
      'Use `import x` in code.\n',
    ]) {
      assert.deepEqual(readTargets(coverage, changed(paths), withText(text)), ['docs/g.md'], text)
    }
  })

  it('does not ask for the text of a test file', () => {
    const paths = ['src/a.ts', 'tests/a.test.ts']
    assert.deepEqual(readTargets(coverageOf(paths, ['src/a.ts']), changed(paths)), [
      'tests/a.test.ts',
    ])
  })

  it('is null beyond the file limit and allowed at it', () => {
    const docs = Array.from({ length: READ_PASS_MAX_FILES + 1 }, (_, i) => `docs/d${i}.md`)
    assert.equal(readTargets(coverageOf(docs, []), changed(docs), plain(docs)), null)
    const some = docs.slice(0, READ_PASS_MAX_FILES)
    assert.equal(
      readTargets(coverageOf(some, []), changed(some), plain(some))?.length,
      READ_PASS_MAX_FILES,
    )
  })
})

describe('which unread files the reading pass can be given', () => {
  const unreadAt = (path: string, ...lines: number[]) => ({
    path,
    hunks: lines.map((line) => ({ start: line, end: line, covered: false })),
    read: false,
    covered: false,
  })
  const spread = Array.from({ length: 9 }, (_, i) => 1000 * (i + 1))

  it('takes a long document or test file with few changed ranges, and nothing it did not before', () => {
    // [path, changed lines, too long in bytes, text, is taken]
    const table: [string, number[], boolean, string | null, boolean][] = [
      ['docs/g.md', [10], false, 'Words.', true],
      ['docs/g.md', [10], true, 'Words.', true],
      ['docs/g.md', [5000], false, 'Words.', true],
      ['tests/a.test.ts', [10, 9000], true, null, true],
      ['docs/g.md', spread.slice(0, 1), false, 'Words.', true],
      ['docs/g.md', spread, true, 'Words.', false],
      ['docs/g.md', spread, false, 'Words.', false],
      ['docs/g.md', [10], true, null, false],
      ['docs/g.md', [10], true, 'import x from "y"', false],
      ['config/settings.json', [10], true, null, false],
      ['src/a.ts', [10], true, null, false],
      ['AGENTS.md', [10], true, 'Words.', false],
    ]
    for (const [path, lines, large, text, taken] of table) {
      assert.equal(
        readPassTakes(unreadAt(path, ...lines), [file(path)], text, large),
        taken,
        `${path} ${lines.join()} ${large} ${String(text)}`,
      )
    }
  })
})
