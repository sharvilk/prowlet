import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_READ_LINES, computeCoverage, readWindows } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import type { ToolCall } from '../../src/core/streamRun.js'

const ROOT = '/tmp/prowlet-ab12'
const hunk = (start: number, count: number): string[] => [
  `@@ -${start},${count} +${start},${count} @@`,
  ...Array.from({ length: count }, (_, i) => ` line ${start + i}`),
]
const modified = (path: string, ...hunks: [number, number][]): string[] => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  ...hunks.flatMap(([s, c]) => hunk(s, c)),
]
const diffOf = (...parts: string[][]) => parseDiff(parts.flat().join('\n') + '\n')
const read = (path: string, extra: Partial<ToolCall> = {}): ToolCall => ({
  tool: 'Read',
  path: path.startsWith('/') ? path : `${ROOT}/${path}`,
  offset: null,
  limit: null,
  ok: true,
  ...extra,
})

describe('computeCoverage', () => {
  const diff = diffOf(modified('src/a.ts', [10, 5], [100, 3]), modified('src/b.ts', [1, 4]))
  const changed = ['src/a.ts', 'src/b.ts']

  it('counts a file read with no window as read over the default window', () => {
    const c = computeCoverage({
      changedPaths: changed,
      diff,
      toolCalls: [read('src/a.ts'), read('src/b.ts')],
      root: ROOT,
    })
    assert.deepEqual(c.filesCovered, ['src/a.ts', 'src/b.ts'])
    assert.deepEqual([c.filesNotRead, c.filesPartial, c.noRead], [[], [], false])
    assert.deepEqual([c.hunksCovered, c.hunksTotal], [3, 3])
  })

  it('lists a file no Read opened, and a partial window that misses a hunk', () => {
    const c = computeCoverage({
      changedPaths: changed,
      diff,
      toolCalls: [read('src/a.ts', { offset: 1, limit: 50 })],
      root: ROOT,
    })
    assert.deepEqual(c.filesNotRead, ['src/b.ts'])
    assert.deepEqual(c.filesPartial, ['src/a.ts'])
    assert.deepEqual(c.filesCovered, [])
    assert.deepEqual([c.hunksCovered, c.hunksTotal], [1, 3])
  })

  it('merges two windows that together span a hunk', () => {
    const d = diffOf(modified('src/a.ts', [45, 10]))
    const calls = [
      read('src/a.ts', { offset: 1, limit: 50 }),
      read('src/a.ts', { offset: 51, limit: 50 }),
    ]
    assert.deepEqual(
      computeCoverage({ changedPaths: ['src/a.ts'], diff: d, toolCalls: calls, root: ROOT })
        .filesCovered,
      ['src/a.ts'],
    )
    const one = computeCoverage({
      changedPaths: ['src/a.ts'],
      diff: d,
      toolCalls: [calls[0] as ToolCall],
      root: ROOT,
    })
    assert.deepEqual(one.filesPartial, ['src/a.ts'])
  })

  it('uses the default window for an offset alone and 1 for a limit alone', () => {
    assert.equal(DEFAULT_READ_LINES, 2000)
    const far = diffOf(modified('src/a.ts', [2500, 3]))
    const at = (extra: Partial<ToolCall>) =>
      computeCoverage({
        changedPaths: ['src/a.ts'],
        diff: far,
        toolCalls: [read('src/a.ts', extra)],
        root: ROOT,
      }).filesCovered
    assert.deepEqual(at({}), [])
    assert.deepEqual(at({ limit: 3000 }), [])
    assert.deepEqual(at({ offset: 2400, limit: 1_000_000_000 }), ['src/a.ts'])
    assert.deepEqual(at({ offset: 2400 }), ['src/a.ts'])
    assert.deepEqual(at({ offset: 2501 }), [])
  })

  it('ignores a Read of a path outside the checkout, and counts it', () => {
    const c = computeCoverage({
      changedPaths: changed,
      diff,
      toolCalls: [
        read('/etc/src/a.ts'),
        read('/tmp/prowlet-ab12-other/src/a.ts'),
        read(`${ROOT}/../src/b.ts`),
        read('../src/b.ts'),
      ],
      root: ROOT,
    })
    assert.deepEqual(c.filesNotRead, changed)
    assert.equal(c.readsOutsideRoot, 4)
    assert.equal(c.noRead, true)
  })

  it('resolves dot segments and relative paths inside the checkout', () => {
    const c = computeCoverage({
      changedPaths: ['src/b.ts'],
      diff,
      toolCalls: [read(`${ROOT}/src/./x/../b.ts`)],
      root: `${ROOT}/`,
    })
    assert.deepEqual(c.filesCovered, ['src/b.ts'])
  })

  it('does not count a Read that failed or has no result', () => {
    const c = computeCoverage({
      changedPaths: changed,
      diff,
      toolCalls: [read('src/a.ts', { ok: false }), read('src/b.ts', { ok: null })],
      root: ROOT,
    })
    assert.deepEqual(c.filesNotRead, changed)
    assert.equal(c.readCalls, 2)
    assert.equal(c.noRead, true)
  })

  it('does not count a Read of a file the pull request did not change', () => {
    const c = computeCoverage({
      changedPaths: changed,
      diff,
      toolCalls: [read('README.md'), read('src/other.ts')],
      root: ROOT,
    })
    assert.deepEqual([c.noRead, c.readCalls], [true, 2])
  })

  it('lists changed files git shows as binary', () => {
    const d = diffOf(['diff --git a/x.png b/x.png', 'Binary files a/x.png and b/x.png differ'])
    const c = computeCoverage({ changedPaths: ['x.png'], diff: d, toolCalls: [], root: ROOT })
    assert.deepEqual(c.binaryFiles, ['x.png'])
  })

  it('never exempts a risk file that git prints as binary', () => {
    const lock = [
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      'Binary files a/pnpm-lock.yaml and b/pnpm-lock.yaml differ',
    ]
    const d = diffOf(modified('src/a.ts', [1, 2]), lock)
    const input = { changedPaths: ['src/a.ts', 'pnpm-lock.yaml'], diff: d, root: ROOT }
    const unread = computeCoverage({ ...input, toolCalls: [read('src/a.ts')] })
    assert.deepEqual(unread.binaryFiles, [])
    assert.deepEqual(unread.notOpened, [])
    assert.deepEqual(unread.filesNotRead, ['pnpm-lock.yaml'])
    assert.equal(unread.required.find((file) => file.path === 'pnpm-lock.yaml')?.covered, false)
    const opened = computeCoverage({
      ...input,
      toolCalls: [read('src/a.ts'), read('pnpm-lock.yaml')],
    })
    // printed as binary, so no Read covers it: it always goes to the owner
    const lockfile = opened.required.find((file) => file.path === 'pnpm-lock.yaml')
    assert.deepEqual([lockfile?.covered, lockfile?.unreadable], [false, 'binary'])
  })

  it('puts deleted, binary and line-less files in notOpened and not in the required set', () => {
    const d = diffOf(
      modified('src/a.ts', [1, 2]),
      [
        'diff --git a/old.ts b/old.ts',
        'deleted file mode 100644',
        '--- a/old.ts',
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-x',
        '-y',
      ],
      ['diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ'],
    )
    const c = computeCoverage({
      changedPaths: ['src/a.ts', 'old.ts', 'img.png'],
      diff: d,
      toolCalls: [read('src/a.ts')],
      root: ROOT,
    })
    assert.deepEqual(c.notOpened, [
      { path: 'old.ts', reason: 'deleted' },
      { path: 'img.png', reason: 'binary' },
    ])
    assert.deepEqual(c.filesCovered, ['src/a.ts'])
    assert.deepEqual(c.filesNotRead, [])
  })

  it('reports a changed file missing from the diff, and a diff file missing from the list', () => {
    const c = computeCoverage({
      changedPaths: ['src/a.ts', 'src/zzz.ts'],
      diff,
      toolCalls: [read('src/a.ts')],
      root: ROOT,
    })
    assert.deepEqual(c.unparsed, ['src/zzz.ts'])
    assert.deepEqual(c.unlisted, ['src/b.ts'])
  })

  it('flags noRead when no Read happened, and a Grep or Glob alone never reads a file', () => {
    const grep: ToolCall = {
      tool: 'Grep',
      path: `${ROOT}/src`,
      offset: null,
      limit: null,
      ok: true,
    }
    const glob: ToolCall = { tool: 'Glob', path: null, offset: null, limit: null, ok: true }
    const c = computeCoverage({
      changedPaths: changed,
      diff,
      toolCalls: [grep, glob, grep],
      root: ROOT,
    })
    assert.equal(c.noRead, true)
    assert.deepEqual([c.readCalls, c.grepCalls, c.globCalls], [0, 2, 1])
    assert.deepEqual(c.filesNotRead, changed)
    assert.equal(
      computeCoverage({
        changedPaths: [],
        diff: { files: [], incomplete: false },
        toolCalls: [],
        root: ROOT,
      }).noRead,
      true,
    )
  })

  it('compares paths in normal form C', () => {
    const name = 'src/café.ts'
    const d = diffOf(modified(name, [1, 2]))
    const c = computeCoverage({
      changedPaths: [name],
      diff: d,
      toolCalls: [read('src/café.ts')],
      root: ROOT,
    })
    assert.deepEqual(c.filesCovered, [name])
  })
})

describe('a Read window', () => {
  const diff = diffOf(modified('src/a.ts', [1, 3], [1500, 3]))
  const covered = (calls: ToolCall[]) =>
    computeCoverage({ changedPaths: ['src/a.ts'], diff, toolCalls: calls, root: ROOT })

  it('covers nothing when offset or limit is present but not usable', () => {
    for (const bad of [
      { limit: 0, invalidWindow: true as const },
      { limit: null, invalidWindow: true as const },
      { offset: null, limit: 5, invalidWindow: true as const },
    ]) {
      const c = covered([read('src/a.ts', bad)])
      assert.deepEqual(
        [c.hunksCovered, c.filesNotRead, c.readsInvalidWindow, c.noRead],
        [0, ['src/a.ts'], 1, true],
      )
    }
  })

  it('covers exactly the lines from offset for limit lines, and 2000 lines when the limit is absent', () => {
    const at = (offset: number | null, limit: number | null) =>
      covered([read('src/a.ts', { offset, limit })]).hunksCovered
    assert.equal(at(1500, 3), 1)
    assert.equal(at(1500, 2), 0)
    assert.equal(at(1501, 3), 0)
    assert.equal(at(1499, 5), 1)
    assert.equal(at(1, 3), 1)
    assert.equal(at(1, 2), 0)
    assert.equal(at(0, 3), 1)
    assert.equal(at(2, 3), 0)
    assert.equal(at(null, null), 2)
    assert.equal(at(null, 1500), 1)
    assert.equal(at(1, 1501), 1)
    assert.equal(at(1, 1502), 2)
  })

  it('credits no Read with more than the default window, however large its limit', () => {
    const far = diffOf(modified('src/a.ts', [1, 3], [2500, 3]))
    const at = (calls: ToolCall[]) =>
      computeCoverage({ changedPaths: ['src/a.ts'], diff: far, toolCalls: calls, root: ROOT })
    const huge = at([read('src/a.ts', { offset: 1, limit: 1_000_000_000 })])
    assert.deepEqual([huge.hunksCovered, huge.hunksTotal, huge.filesPartial], [1, 2, ['src/a.ts']])
    const both = at([
      read('src/a.ts', { offset: 1, limit: 1_000_000_000 }),
      read('src/a.ts', { offset: 2400, limit: 1_000_000_000 }),
    ])
    assert.equal(both.hunksCovered, 2)
  })

  it('counts a Read once, under its first reason: outside the checkout before a bad window', () => {
    const c = covered([
      read('/etc/passwd', { invalidWindow: true }),
      read('src/a.ts', { offset: null, limit: 0, invalidWindow: true }),
    ])
    assert.deepEqual([c.readsOutsideRoot, c.readsInvalidWindow, c.readCalls], [1, 1, 2])
  })

  it('does not credit a read of lines 1499 to 1503 as lines 1 to 5', () => {
    const c = covered([read('src/a.ts', { offset: null, limit: 5, invalidWindow: true })])
    assert.equal(c.hunksCovered, 0)
  })

  it('counts a path ending in a slash as covering nothing', () => {
    const c = covered([read(`${ROOT}/src/a.ts/`)])
    assert.deepEqual([c.hunksCovered, c.noRead, c.readCalls], [0, true, 1])
  })
})

describe('computeCoverage: renames and files with no changed lines', () => {
  const none = (changedPaths: string[], diffText: string) =>
    computeCoverage({ changedPaths, diff: parseDiff(diffText), toolCalls: [], root: ROOT })
  const moveInto = [
    'diff --git a/examples/release.yml b/.github/workflows/release.yml',
    'similarity index 100%',
    'rename from examples/release.yml',
    'rename to .github/workflows/release.yml',
    '',
  ].join('\n')

  it('requires a pure rename into a risk path, with nothing left out', () => {
    const c = none(['.github/workflows/release.yml'], moveInto)
    assert.deepEqual(
      c.required.map((f) => f.path),
      ['.github/workflows/release.yml'],
    )
    assert.deepEqual(c.filesNotRead, ['.github/workflows/release.yml'])
    assert.deepEqual(c.notOpened, [])
  })

  it('counts the moved risk file as covered once one Read succeeded', () => {
    const c = computeCoverage({
      changedPaths: ['.github/workflows/release.yml'],
      diff: parseDiff(moveInto),
      toolCalls: [read('.github/workflows/release.yml')],
      root: ROOT,
    })
    assert.deepEqual(c.filesCovered, ['.github/workflows/release.yml'])
    assert.deepEqual(c.notOpened, [])
  })

  it('requires a file renamed out of a risk path and printed binary', () => {
    const out = [
      'diff --git a/pnpm-lock.yaml b/notes.txt',
      'similarity index 60%',
      'rename from pnpm-lock.yaml',
      'rename to notes.txt',
      'index 1..2 100644',
      'Binary files a/pnpm-lock.yaml and b/notes.txt differ',
      '',
    ].join('\n')
    const c = none(['notes.txt'], out)
    assert.deepEqual(
      c.required.map((f) => f.path),
      ['notes.txt'],
    )
    assert.deepEqual(c.notOpened, [])
    assert.deepEqual(c.binaryFiles, [])
  })

  it('requires a pure rename between two non-risk paths, and covers it after one Read', () => {
    const plain = [
      'diff --git a/examples/a.js b/src/plugins/a.js',
      'similarity index 100%',
      'rename from examples/a.js',
      'rename to src/plugins/a.js',
      '',
    ].join('\n')
    const c = none(['src/plugins/a.js'], plain)
    assert.deepEqual(
      c.required.map((f) => f.path),
      ['src/plugins/a.js'],
    )
    assert.deepEqual([c.notOpened, c.filesNotRead], [[], ['src/plugins/a.js']])
    const read1 = computeCoverage({
      changedPaths: ['src/plugins/a.js'],
      diff: parseDiff(plain),
      toolCalls: [read('src/plugins/a.js')],
      root: ROOT,
    })
    assert.deepEqual(read1.filesCovered, ['src/plugins/a.js'])
  })

  it('requires a mode-only change, and covers it after one Read', () => {
    const mode = [
      'diff --git a/scripts/run.sh b/scripts/run.sh',
      'old mode 100644',
      'new mode 100755',
      '',
    ].join('\n')
    const c = none(['scripts/run.sh'], mode)
    assert.deepEqual(
      c.required.map((f) => f.path),
      ['scripts/run.sh'],
    )
    assert.deepEqual(c.notOpened, [])
    const read1 = computeCoverage({
      changedPaths: ['scripts/run.sh'],
      diff: parseDiff(mode),
      toolCalls: [read('scripts/run.sh')],
      root: ROOT,
    })
    assert.deepEqual(read1.filesCovered, ['scripts/run.sh'])
  })

  it('requires an empty new file, and covers it after one Read', () => {
    const empty = [
      'diff --git a/src/empty.ts b/src/empty.ts',
      'new file mode 100644',
      'index 0000000..e69de29',
      '',
    ].join('\n')
    assert.deepEqual(
      none(['src/empty.ts'], empty).required.map((f) => f.path),
      ['src/empty.ts'],
    )
    const read1 = computeCoverage({
      changedPaths: ['src/empty.ts'],
      diff: parseDiff(empty),
      toolCalls: [read('src/empty.ts')],
      root: ROOT,
    })
    assert.deepEqual(read1.filesCovered, ['src/empty.ts'])
  })
})

describe('computeCoverage: default deny for binary files, links and submodules', () => {
  const pngSection = (path: string, extra: string[] = []): string =>
    [
      `diff --git a/${path} b/${path}`,
      ...extra,
      `Binary files a/${path} and b/${path} differ`,
      '',
    ].join('\n')
  const cover = (paths: string[], diffText: string, calls: ToolCall[] = []) =>
    computeCoverage({
      changedPaths: paths,
      diff: parseDiff(diffText),
      toolCalls: calls,
      root: ROOT,
    })

  it('exempts a changed png', () => {
    const c = cover(['logo.png'], pngSection('logo.png', ['index 1..2 100644']))
    assert.deepEqual(c.required, [])
    assert.deepEqual(c.notOpened, [{ path: 'logo.png', reason: 'binary' }])
  })

  it('requires a png whose mode changed', () => {
    const c = cover(
      ['logo.png'],
      pngSection('logo.png', ['old mode 100644', 'new mode 100755', 'index 1..2']),
    )
    assert.deepEqual(
      c.required.map((f) => f.path),
      ['logo.png'],
    )
    assert.deepEqual(c.notOpened, [])
    const opened = cover(
      ['logo.png'],
      pngSection('logo.png', ['old mode 100644', 'new mode 100755', 'index 1..2']),
      [read('logo.png')],
    )
    assert.deepEqual([opened.filesCovered, opened.required[0]?.unreadable], [[], 'binary'])
  })

  it('requires a png added at mode 100755, and no Read ever covers it', () => {
    const added = pngSection('logo.png', ['new file mode 100755', 'index 0..1'])
    assert.deepEqual(cover(['logo.png'], added).notOpened, [])
    const opened = cover(['logo.png'], added, [read('logo.png')])
    assert.deepEqual(opened.notOpened, [])
    assert.deepEqual([opened.filesCovered, opened.required[0]?.unreadable], [[], 'binary'])
    const font = pngSection('f.woff2', ['new file mode 100755', 'index 0..1'])
    assert.deepEqual(cover(['f.woff2'], font, [read('f.woff2')]).notOpened, [])
  })

  it('exempts a png added at mode 100644 and a woff2 with no mode printed', () => {
    const png = cover(['logo.png'], pngSection('logo.png', ['new file mode 100644', 'index 0..1']))
    assert.deepEqual(png.notOpened, [{ path: 'logo.png', reason: 'binary' }])
    const font = cover(['f.woff2'], pngSection('f.woff2'))
    assert.deepEqual(font.notOpened, [{ path: 'f.woff2', reason: 'binary' }])
  })

  it('requires a png under a CI folder, and a Read does not cover it', () => {
    const path = '.github/workflows/x.png'
    const c = cover([path], pngSection(path, ['index 1..2 100644']), [read(path)])
    assert.deepEqual([c.notOpened, c.binaryFiles, c.filesCovered], [[], [], []])
    assert.equal(c.required[0]?.unreadable, 'binary')
  })

  it('requires a path missing from the checkout listing, even renamed with no mode line, after a Read', () => {
    const renamed = [
      'diff --git a/lnk b/docs.md',
      'similarity index 100%',
      'rename from lnk',
      'rename to docs.md',
      '',
    ].join('\n')
    const input = {
      changedPaths: ['docs.md'],
      diff: parseDiff(renamed),
      toolCalls: [read('docs.md')],
      root: ROOT,
    }
    assert.deepEqual(computeCoverage(input).filesCovered, ['docs.md'])
    const listed = computeCoverage({ ...input, regularFiles: new Set(['src/a.ts']) })
    assert.deepEqual([listed.filesCovered, listed.required[0]?.unreadable], [[], 'not-a-file'])
    const present = computeCoverage({ ...input, regularFiles: new Set(['docs.md']) })
    assert.deepEqual(present.filesCovered, ['docs.md'])
  })

  describe('a file with no content diff, told apart by the checkout', () => {
    const renameOf = (from: string, to: string): string =>
      [
        `diff --git a/${from} b/${to}`,
        'similarity index 100%',
        `rename from ${from}`,
        `rename to ${to}`,
        '',
      ].join('\n')
    const check = (
      from: string,
      to: string,
      facts: { nul?: boolean; executable?: boolean },
      reads: ToolCall[] = [read(to)],
    ) =>
      computeCoverage({
        changedPaths: [to],
        diff: parseDiff(renameOf(from, to)),
        toolCalls: reads,
        root: ROOT,
        regularFiles: new Set([to]),
        binaryByContent: new Set(facts.nul === true ? [to] : []),
        executable: new Set(facts.executable === true ? [to] : []),
      })
    const outcome = (c: ReturnType<typeof check>) => [c.filesCovered, c.required[0]?.unreadable]

    it('stops a non-media binary that was only renamed, after a Read', () => {
      assert.deepEqual(outcome(check('lib/a.jar', 'lib/b.jar', { nul: true })), [[], 'binary'])
      assert.deepEqual(outcome(check('a.pdf', 'b.pdf', { nul: true })), [[], 'binary'])
      assert.deepEqual(outcome(check('bin/tool', 'bin/tool2', { nul: true })), [[], 'binary'])
    })

    it('stops a script with a NUL byte renamed to a png, whose old path is not media', () => {
      assert.deepEqual(outcome(check('src/x.js', 'x.png', { nul: true })), [[], 'binary'])
    })

    it('still covers a png or a text file only renamed, after one Read', () => {
      assert.deepEqual(outcome(check('a.png', 'b.png', { nul: true })), [['b.png'], undefined])
      assert.deepEqual(outcome(check('a.ts', 'b.ts', {})), [['b.ts'], undefined])
      assert.deepEqual(outcome(check('a.png', 'b.png', { nul: true }, [])), [[], undefined])
    })

    it('stops a media or font file the checkout holds executable, however git printed it', () => {
      assert.deepEqual(outcome(check('a.png', 'b.png', { nul: true, executable: true })), [
        [],
        'binary',
      ])
      assert.deepEqual(outcome(check('f.woff2', 'f.woff2', { nul: true, executable: true })), [
        [],
        'binary',
      ])
    })

    it('stops an executable media file even when the checkout shows no NUL byte', () => {
      assert.deepEqual(outcome(check('a.png', 'b.png', { executable: true })), [[], 'binary'])
    })

    it('stops a media file whose mode line says 100755, with nothing from the checkout', () => {
      const modeOnly = [
        'diff --git a/logo.png b/logo.png',
        'old mode 100644',
        'new mode 100755',
        '',
      ].join('\n')
      const c = computeCoverage({
        changedPaths: ['logo.png'],
        diff: parseDiff(modeOnly),
        toolCalls: [read('logo.png')],
        root: ROOT,
      })
      assert.deepEqual([c.filesCovered, c.required[0]?.unreadable], [[], 'binary'])
    })

    it('does not stop a text script only because it is executable', () => {
      assert.deepEqual(outcome(check('a.sh', 'b.sh', { executable: true })), [['b.sh'], undefined])
    })

    it('reads a changed path with a ./ prefix against the plain listing', () => {
      const c = computeCoverage({
        changedPaths: ['./docs.md'],
        diff: parseDiff(renameOf('old.md', 'docs.md')),
        toolCalls: [read('docs.md')],
        root: ROOT,
        regularFiles: new Set(['docs.md']),
      })
      assert.deepEqual([c.filesCovered, c.required[0]?.unreadable], [['./docs.md'], undefined])
    })
  })

  it('requires a png renamed with no change, and covers it after one Read', () => {
    const renamed = [
      'diff --git a/logo.png b/img/logo.png',
      'similarity index 100%',
      'rename from logo.png',
      'rename to img/logo.png',
      '',
    ].join('\n')
    assert.deepEqual(
      cover(['img/logo.png'], renamed).required.map((f) => f.path),
      ['img/logo.png'],
    )
    assert.deepEqual(cover(['img/logo.png'], renamed, [read('img/logo.png')]).filesCovered, [
      'img/logo.png',
    ])
  })

  it('requires a png renamed from a path that is not a known binary', () => {
    const renamed = [
      'diff --git a/src/x.js b/x.png',
      'similarity index 50%',
      'rename from src/x.js',
      'rename to x.png',
      'index 1..2 100644',
      'Binary files a/src/x.js and b/x.png differ',
      '',
    ].join('\n')
    assert.deepEqual(
      cover(['x.png'], renamed).required.map((f) => f.path),
      ['x.png'],
    )
  })

  it('exempts a text file with a NUL byte that was added as x.png', () => {
    const c = cover(['x.png'], pngSection('x.png', ['new file mode 100644', 'index 0..1']))
    assert.deepEqual(c.notOpened, [{ path: 'x.png', reason: 'binary' }])
  })

  it('requires a link that replaced a png, and no Read ever covers it', () => {
    const typeChange = [
      'diff --git a/logo.png b/logo.png',
      'deleted file mode 100644',
      'index 1..0',
      'Binary files a/logo.png and /dev/null differ',
      'diff --git a/logo.png b/logo.png',
      'new file mode 120000',
      'index 0..2',
      '--- /dev/null',
      '+++ b/logo.png',
      '@@ -0,0 +1 @@',
      '+../../etc/passwd',
      '',
    ].join('\n')
    const c = cover(['logo.png'], typeChange, [read('logo.png')])
    assert.deepEqual(c.notOpened, [])
    assert.deepEqual(c.filesCovered, [])
    assert.equal(c.required[0]?.unreadable, 'symlink')
    assert.equal(c.required[0]?.covered, false)
  })

  it('requires a submodule bump, and no Read ever covers it', () => {
    const bump = [
      'diff --git a/vendor b/vendor',
      'index 5c8e833..8d65ec4 160000',
      '--- a/vendor',
      '+++ b/vendor',
      '@@ -1 +1 @@',
      '-Subproject commit 5c8e8334',
      '+Subproject commit 8d65ec47',
      '',
    ].join('\n')
    const c = cover(['vendor'], bump, [read('vendor')])
    assert.equal(c.required[0]?.unreadable, 'submodule')
    assert.deepEqual([c.filesCovered, c.filesNotRead], [[], ['vendor']])
  })

  for (const ext of ['jar', 'so', 'zip', 'pdf', 'class', 'wasm', 'dylib', 'dll', 'exe', 'gz']) {
    it(`requires a changed .${ext} file, and no Read ever covers it`, () => {
      const path = `lib/thing.${ext}`
      const c = cover([path], pngSection(path, ['index 1..2 100644']))
      assert.deepEqual(
        c.required.map((f) => f.path),
        [path],
      )
      assert.deepEqual([c.notOpened, c.binaryFiles], [[], []])
      assert.deepEqual(c.filesNotRead, [path])
      const opened = cover([path], pngSection(path, ['index 1..2 100644']), [read(path)])
      assert.deepEqual([opened.filesCovered, opened.required[0]?.unreadable], [[], 'binary'])
      assert.equal(opened.required[0]?.covered, false)
    })
  }

  for (const ext of [
    'png',
    'woff2',
    'woff',
    'ttf',
    'otf',
    'eot',
    'jpg',
    'gif',
    'webp',
    'mp3',
    'mp4',
    'wav',
  ]) {
    it(`exempts a changed .${ext} file alone, as binary`, () => {
      const path = `assets/thing.${ext}`
      const c = cover([path], pngSection(path, ['index 1..2 100644']))
      assert.deepEqual(c.required, [])
      assert.deepEqual(c.notOpened, [{ path, reason: 'binary' }])
      assert.deepEqual(c.binaryFiles, [path])
    })
  }
})

describe('computeCoverage: binary files, normal-form twins', () => {
  const binaryOf = (path: string): string[] => [
    `diff --git a/${path} b/${path}`,
    `Binary files a/${path} and b/${path} differ`,
  ]

  it('exempts only a known binary extension; any other binary file is required', () => {
    const d = diffOf(
      binaryOf('src/index.js'),
      binaryOf('assets/logo.png'),
      binaryOf('assets/LOGO.PNG'),
      binaryOf('Makefile'),
      binaryOf('.png'),
    )
    const c = computeCoverage({
      changedPaths: ['src/index.js', 'assets/logo.png', 'assets/LOGO.PNG', 'Makefile', '.png'],
      diff: d,
      toolCalls: [],
      root: ROOT,
    })
    assert.deepEqual(
      c.required.map((f) => f.path),
      ['src/index.js', 'Makefile', '.png'],
    )
    assert.deepEqual(c.binaryFiles, ['assets/logo.png', 'assets/LOGO.PNG'])
    assert.deepEqual(c.filesNotRead, ['src/index.js', 'Makefile', '.png'])
  })

  it('never counts an unknown binary as covered, even after a successful Read', () => {
    const d = diffOf(binaryOf('src/index.js'))
    const c = computeCoverage({
      changedPaths: ['src/index.js'],
      diff: d,
      toolCalls: [read('src/index.js')],
      root: ROOT,
    })
    assert.deepEqual(c.filesCovered, [])
    assert.equal(c.required[0]?.unreadable, 'binary')
    assert.deepEqual(c.notOpened, [])
  })

  it('sends the second spelling of a path that differs only in normal form to unparsed', () => {
    const nfd = 'src/cafe\u0301.ts'
    const nfc = 'src/caf\u00e9.ts'
    const d = diffOf(
      [
        'diff --git "a/src/cafe\\314\\201.ts" "b/src/cafe\\314\\201.ts"',
        '--- "a/src/cafe\\314\\201.ts"',
        '+++ "b/src/cafe\\314\\201.ts"',
        ...hunk(1, 2),
      ],
      [
        'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
        '--- "a/src/caf\\303\\251.ts"',
        '+++ "b/src/caf\\303\\251.ts"',
        ...hunk(1, 2),
      ],
    )
    const c = computeCoverage({
      changedPaths: [nfd, nfc],
      diff: d,
      toolCalls: [read(nfd)],
      root: ROOT,
    })
    assert.deepEqual(c.unparsed, [nfc])
  })

  it('does not report the same path listed twice as unparsed', () => {
    const d = diffOf(modified('src/a.ts', [1, 2]))
    const c = computeCoverage({
      changedPaths: ['src/a.ts', 'src/a.ts'],
      diff: d,
      toolCalls: [read('src/a.ts')],
      root: ROOT,
    })
    assert.deepEqual(c.unparsed, [])
  })
})

describe('computeCoverage with a checkout reached through a link', () => {
  const linked = '/var/folders/x/run-1/tree'
  const real = '/private/var/folders/x/run-1/tree'
  const diff = diffOf(modified('src/a.ts', [1, 4]), modified('src/b.ts', [1, 4]))
  const cover = (paths: string[]) =>
    computeCoverage({
      changedPaths: ['src/a.ts', 'src/b.ts'],
      diff,
      toolCalls: paths.map((path) => read(path)),
      root: [linked, real],
    })

  it('counts reads by the real path', () => {
    const c = cover([`${real}/src/a.ts`, `${real}/src/b.ts`])
    assert.deepEqual(c.filesCovered, ['src/a.ts', 'src/b.ts'])
    assert.deepEqual([c.readsOutsideRoot, c.noRead], [0, false])
  })

  it('counts reads by the linked path, and a mix', () => {
    const c = cover([`${linked}/src/a.ts`, `${real}/./src/../src/b.ts`])
    assert.deepEqual(c.filesCovered, ['src/a.ts', 'src/b.ts'])
    assert.equal(c.readsOutsideRoot, 0)
  })

  it('keeps a path outside both spellings outside', () => {
    const c = cover([`/private/var/folders/x/run-2/tree/src/a.ts`, `${real}/../x.ts`, '/etc/hosts'])
    assert.deepEqual(c.filesCovered, [])
    assert.equal(c.readsOutsideRoot, 3)
  })

  it('does not count the real path when only the linked root is given', () => {
    const c = computeCoverage({
      changedPaths: ['src/a.ts'],
      diff,
      toolCalls: [read(`${real}/src/a.ts`)],
      root: linked,
    })
    assert.equal(c.readsOutsideRoot, 1)
  })
})

describe('readWindows', () => {
  it('merges the windows of the Reads that worked, per file, and skips the ones that did not', () => {
    const windows = readWindows(
      [
        read('src/a.ts', { offset: 10, limit: 20 }),
        read('src/a.ts', { offset: 25, limit: 20 }),
        read('src/a.ts', { offset: 100, limit: 5 }),
        read('src/a.ts', { offset: 500, limit: 5, ok: false }),
        read('src/a.ts', { offset: 600, limit: 5, invalidWindow: true }),
        read('src/b.ts'),
        read('/elsewhere/c.ts'),
        { ...read('src/d.ts'), tool: 'Grep' },
      ],
      ROOT,
    )
    assert.deepEqual(windows.get('src/a.ts'), [
      { start: 10, end: 44 },
      { start: 100, end: 104 },
    ])
    assert.deepEqual(windows.get('src/b.ts'), [{ start: 1, end: DEFAULT_READ_LINES }])
    assert.deepEqual([...windows.keys()].sort(), ['src/a.ts', 'src/b.ts'])
  })
})
