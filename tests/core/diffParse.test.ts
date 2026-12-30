import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  comparablePath,
  findDiffFile,
  isRenamedAway,
  parseDiff,
  rangeInDiff,
} from '../../src/core/diffParse.js'
import { SMALL_DIFF } from '../findingFixtures.js'

describe('parseDiff', () => {
  it('gives the new-side range of every hunk, added and context lines both', () => {
    const parsed = parseDiff(SMALL_DIFF)
    assert.deepEqual(
      parsed.files.map((f) => [f.path, f.status, f.hunks]),
      [
        [
          'src/a.ts',
          'modified',
          [
            { start: 10, end: 15 },
            { start: 40, end: 42 },
          ],
        ],
        ['src/b.ts', 'added', [{ start: 1, end: 3 }]],
      ],
    )
  })

  it('answers whether a line or a range sits in one hunk', () => {
    const file = findDiffFile(parseDiff(SMALL_DIFF), 'src/a.ts')
    assert.ok(file)
    if (!file) return
    assert.equal(rangeInDiff(file, 10), true)
    assert.equal(rangeInDiff(file, 15), true)
    assert.equal(rangeInDiff(file, 16), false)
    assert.equal(rangeInDiff(file, 9), false)
    assert.equal(rangeInDiff(file, 12, 14), true)
    assert.equal(rangeInDiff(file, 14, 41), false, 'a range may not span two hunks')
  })

  it('knows a deleted file by the path it had, with no new-side lines', () => {
    const parsed = parseDiff(
      [
        'diff --git a/gone.txt b/gone.txt',
        'deleted file mode 100644',
        '--- a/gone.txt',
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-a',
        '-b',
        '',
      ].join('\n'),
    )
    assert.deepEqual(parsed.files, [
      {
        path: 'gone.txt',
        oldPath: null,
        status: 'deleted',
        binary: false,
        mode: null,
        modeChanged: false,
        modes: ['100644'],
        hunks: [],
      },
    ])
  })

  it('reads a pure rename and a rename with edits, keeping the old name', () => {
    const parsed = parseDiff(
      [
        'diff --git a/old name.ts b/new name.ts',
        'similarity index 100%',
        'rename from old name.ts',
        'rename to new name.ts',
        'diff --git a/x.ts b/y.ts',
        'similarity index 80%',
        'rename from x.ts',
        'rename to y.ts',
        '--- a/x.ts',
        '+++ b/y.ts',
        '@@ -1,1 +1,2 @@',
        ' same',
        '+more',
        '',
      ].join('\n'),
    )
    assert.deepEqual(
      parsed.files.map((f) => [f.path, f.oldPath, f.status, f.hunks.length]),
      [
        ['new name.ts', 'old name.ts', 'renamed', 0],
        ['y.ts', 'x.ts', 'renamed', 1],
      ],
    )
    assert.equal(isRenamedAway(parsed, 'x.ts'), true)
    assert.equal(isRenamedAway(parsed, 'y.ts'), false)
  })

  it('marks a binary file and gives it no lines', () => {
    const parsed = parseDiff(
      'diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n',
    )
    assert.deepEqual(parsed.files, [
      {
        path: 'logo.png',
        oldPath: null,
        status: 'modified',
        binary: true,
        mode: '100644',
        modeChanged: false,
        modes: ['100644', '100644'],
        hunks: [],
      },
    ])
    const patch = parseDiff(
      'diff --git a/a.bin b/a.bin\nnew file mode 100644\nGIT binary patch\nliteral 3\n',
    )
    assert.equal(patch.files[0]?.binary, true)
    assert.equal(patch.files[0]?.status, 'added')
  })

  it('does not count the "No newline at end of file" marker as a line', () => {
    const parsed = parseDiff(
      [
        'diff --git a/n.txt b/n.txt',
        '--- a/n.txt',
        '+++ b/n.txt',
        '@@ -1,2 +1,2 @@',
        ' keep',
        '-last',
        '\\ No newline at end of file',
        '+last!',
        '\\ No newline at end of file',
        'diff --git a/m.txt b/m.txt',
        '--- a/m.txt',
        '+++ b/m.txt',
        '@@ -5 +5 @@',
        '-q',
        '+r',
        '',
      ].join('\n'),
    )
    assert.deepEqual(
      parsed.files.map((f) => [f.path, f.hunks]),
      [
        ['n.txt', [{ start: 1, end: 2 }]],
        ['m.txt', [{ start: 5, end: 5 }]],
      ],
    )
  })

  it('handles paths with spaces, with and without a trailing tab, and quoted paths', () => {
    const parsed = parseDiff(
      [
        'diff --git a/my dir/a b.ts b/my dir/a b.ts',
        '--- a/my dir/a b.ts\t',
        '+++ b/my dir/a b.ts\t',
        '@@ -1 +1 @@',
        '-x',
        '+y',
        'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
        'new file mode 100644',
        '--- /dev/null',
        '+++ "b/caf\\303\\251.ts"',
        '@@ -0,0 +1 @@',
        '+z',
        'diff --git a/sp ace.png b/sp ace.png',
        'Binary files a/sp ace.png and b/sp ace.png differ',
        '',
      ].join('\n'),
    )
    assert.deepEqual(
      parsed.files.map((f) => f.path),
      ['my dir/a b.ts', 'café.ts', 'sp ace.png'],
    )
  })

  it('does not take a removed line that reads "-- x" for a file header', () => {
    const parsed = parseDiff(
      [
        'diff --git a/q.sql b/q.sql',
        '--- a/q.sql',
        '+++ b/q.sql',
        '@@ -1,3 +1,3 @@',
        ' select 1',
        '--- comment',
        '+-- other',
        ' ;',
        '',
      ].join('\n'),
    )
    assert.equal(parsed.files.length, 1)
    assert.deepEqual(parsed.files[0]?.hunks, [{ start: 1, end: 3 }])
  })

  it('reads a plain unified diff with no git header, and CRLF line ends', () => {
    const parsed = parseDiff(
      '--- a/one.txt\r\n+++ b/one.txt\r\n@@ -1 +1,2 @@\r\n a\r\n+b\r\n--- a/two.txt\r\n+++ b/two.txt\r\n@@ -3 +3 @@\r\n-x\r\n+y\r\n',
    )
    assert.deepEqual(
      parsed.files.map((f) => [f.path, f.hunks]),
      [
        ['one.txt', [{ start: 1, end: 2 }]],
        ['two.txt', [{ start: 3, end: 3 }]],
      ],
    )
  })

  it('never throws on a cut-off or empty diff', () => {
    assert.deepEqual(parseDiff('').files, [])
    assert.deepEqual(parseDiff('garbage\nmore').files, [])
    const cut = parseDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,9 +1,9 @@\n x\n+y')
    assert.deepEqual(cut.files[0]?.hunks, [{ start: 1, end: 2 }])
  })
})

describe('paths and repeated files', () => {
  it('compares paths without a leading ./ and in Unicode normal form C, and nothing else', () => {
    assert.equal(comparablePath('./a/b.ts'), 'a/b.ts')
    assert.equal(comparablePath('././a.ts'), 'a.ts')
    assert.equal(comparablePath('caf\u0065\u0301'), 'caf\u00e9')
    for (const path of ['A/b.ts', 'a/b.ts/', 'b/a/b.ts', 'a//b.ts', '/a/b.ts', '.a/b.ts']) {
      assert.notEqual(comparablePath(path), 'a/b.ts', path)
    }
    const parsed = parseDiff(SMALL_DIFF)
    assert.equal(findDiffFile(parsed, './src/a.ts')?.path, 'src/a.ts')
    assert.equal(findDiffFile(parsed, 'SRC/a.ts'), undefined)
  })

  it('merges the hunks of a file named in two sections of one diff, in order', () => {
    const parsed = parseDiff(
      [
        'diff --git a/x.ts b/x.ts',
        '--- a/x.ts',
        '+++ b/x.ts',
        '@@ -30 +30 @@',
        '-a',
        '+b',
        'diff --git a/x.ts b/x.ts',
        '--- a/x.ts',
        '+++ b/x.ts',
        '@@ -2 +2 @@',
        '-a',
        '+b',
        '',
      ].join('\n'),
    )
    assert.equal(parsed.files.length, 1)
    const file = findDiffFile(parsed, 'x.ts')
    assert.deepEqual(file?.hunks, [
      { start: 2, end: 2 },
      { start: 30, end: 30 },
    ])
    assert.ok(file !== undefined && rangeInDiff(file, 2) && rangeInDiff(file, 30))
  })
})

describe('parseDiff: a link replaced by a file, and a quoted path with a tab', () => {
  it('reads a type change, printed as a deletion and an addition, as one added file', () => {
    const typeChange = [
      'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
      'deleted file mode 120000',
      'index 1111111..0000000',
      '--- a/.github/workflows/ci.yml',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-../ci.yml',
      '\\ No newline at end of file',
      'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
      'new file mode 100644',
      'index 0000000..2222222',
      '--- /dev/null',
      '+++ b/.github/workflows/ci.yml',
      '@@ -0,0 +1 @@',
      '+name: ci',
      '',
    ].join('\n')
    const parsed = parseDiff(typeChange)
    assert.deepEqual(
      parsed.files.map((f) => [f.path, f.status, f.hunks]),
      [['.github/workflows/ci.yml', 'added', [{ start: 1, end: 1 }]]],
    )
  })

  it('keeps a file deleted when every section deletes it', () => {
    const twice = [
      'diff --git a/x.ts b/x.ts',
      'deleted file mode 100644',
      '--- a/x.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-a',
      'diff --git a/x.ts b/x.ts',
      'deleted file mode 100644',
      '--- a/x.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-a',
      '',
    ].join('\n')
    assert.deepEqual(
      parseDiff(twice).files.map((f) => [f.path, f.status]),
      [['x.ts', 'deleted']],
    )
  })

  it('drops the tab git adds after a quoted path with a space', () => {
    const quoted = [
      'diff --git "a/caf\\303\\251 h.txt" "b/caf\\303\\251 h.txt"',
      'index 1..2 100644',
      '--- "a/caf\\303\\251 h.txt"\t',
      '+++ "b/caf\\303\\251 h.txt"\t',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '',
    ].join('\n')
    assert.deepEqual(
      parseDiff(quoted).files.map((f) => [f.path, f.status]),
      [['caf\u00e9 h.txt', 'modified']],
    )
  })
})

describe('parseDiff: modes, type changes and a hunk cut short', () => {
  const deletedBinary = [
    'diff --git a/logo.png b/logo.png',
    'deleted file mode 100644',
    'index 1111111..0000000',
    'Binary files a/logo.png and /dev/null differ',
  ]
  const newLink = [
    'diff --git a/logo.png b/logo.png',
    'new file mode 120000',
    'index 0000000..2222222',
    '--- /dev/null',
    '+++ b/logo.png',
    '@@ -0,0 +1 @@',
    '+../../etc/passwd',
    '\\ No newline at end of file',
  ]
  const deletedLink = [
    'diff --git a/logo.png b/logo.png',
    'deleted file mode 120000',
    'index 2222222..0000000',
    '--- a/logo.png',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-../../etc/passwd',
    '\\ No newline at end of file',
  ]
  const newBinary = [
    'diff --git a/logo.png b/logo.png',
    'new file mode 100644',
    'index 0000000..1111111',
    'Binary files /dev/null and b/logo.png differ',
  ]

  it('takes the later section when a binary file is replaced by a link: not binary, a link', () => {
    const [file] = parseDiff([...deletedBinary, ...newLink, ''].join('\n')).files
    assert.equal(file?.binary, false)
    assert.equal(file?.status, 'added')
    assert.equal(file?.mode, '120000')
    assert.equal(file?.modeChanged, true)
    assert.deepEqual(file?.hunks, [{ start: 1, end: 1 }])
  })

  it('takes the later section when a link is replaced by a binary file: binary, regular', () => {
    const [file] = parseDiff([...deletedLink, ...newBinary, ''].join('\n')).files
    assert.equal(file?.binary, true)
    assert.equal(file?.status, 'added')
    assert.equal(file?.mode, '100644')
    assert.equal(file?.modeChanged, true)
    assert.deepEqual(file?.hunks, [])
  })

  it('reads the new mode of a new file, the old and new mode of a change, and an index line', () => {
    const parse = (lines: string[]) => parseDiff([...lines, ''].join('\n')).files[0]
    const added = parse(['diff --git a/x b/x', 'new file mode 100755', 'index 0..1'])
    assert.deepEqual([added?.mode, added?.modeChanged], ['100755', false])
    const chmod = parse(['diff --git a/x b/x', 'old mode 100644', 'new mode 100755'])
    assert.deepEqual([chmod?.mode, chmod?.modeChanged], ['100755', true])
    const bump = parse(['diff --git a/v b/v', 'index 5c8e833..8d65ec4 160000'])
    assert.deepEqual([bump?.mode, bump?.modeChanged], ['160000', false])
    const plain = parse(['diff --git a/x b/x', 'index 1..2 100644', '--- a/x', '+++ b/x'])
    assert.deepEqual([plain?.mode, plain?.modeChanged], ['100644', false])
    const none = parse([
      'diff --git a/x b/x',
      'similarity index 100%',
      'rename from x',
      'rename to y',
    ])
    assert.deepEqual([none?.mode, none?.modeChanged], [null, false])
    assert.deepEqual(
      [added?.modes, chmod?.modes, bump?.modes, plain?.modes, none?.modes],
      [['100755'], ['100644', '100755'], ['160000', '160000'], ['100644', '100644'], [null, null]],
    )
    const gone = parse(['diff --git a/x b/x', 'deleted file mode 120000', 'index 1..0'])
    assert.deepEqual(gone?.modes, ['120000'])
  })

  it('gives a deleted file no mode', () => {
    const [file] = parseDiff([...deletedBinary, ''].join('\n')).files
    assert.deepEqual([file?.status, file?.mode, file?.modeChanged], ['deleted', null, false])
  })

  it('marks a diff incomplete when a hunk ends before its header counts are met', () => {
    const cut = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,9 +1,9 @@\n x\n+y'
    assert.equal(parseDiff(cut).incomplete, true)
    const cutByNext =
      'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n x\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-p\n+q\n'
    assert.equal(parseDiff(cutByNext).incomplete, true)
  })

  it('does not mark a whole diff incomplete', () => {
    assert.equal(parseDiff(SMALL_DIFF).incomplete, false)
    assert.equal(parseDiff('').incomplete, false)
  })
})

describe('a file named more than once', () => {
  let seed = 7
  const next = (n: number): number => {
    seed = (seed * 48271) % 2147483647
    return seed % n
  }
  const section = (): string => {
    const path = `src/f${next(12)}.ts`
    const at = next(50) + 1
    const kind = next(5)
    const git = `diff --git a/${path} b/${path}\n`
    if (kind === 0)
      return `${git}deleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n`
    if (kind === 1)
      return `${git}new file mode 120000\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`
    if (kind === 2) return `${git}Binary files a/${path} and b/${path} differ\n`
    if (kind === 3) return `${git}old mode 100644\nnew mode 100755\n`
    return `${git}--- a/${path}\n+++ b/${path}\n@@ -${at} +${at} @@\n-a\n+b\n`
  }

  // the merge as it is stated, searching the whole list each time
  const merged = (sections: readonly string[]): unknown[] => {
    const files: ReturnType<typeof parseDiff>['files'] = []
    for (const file of sections.flatMap((one) => parseDiff(one).files)) {
      const same = files.find((known) => known.path === file.path)
      if (same === undefined) {
        files.push(file)
        continue
      }
      same.hunks = [...same.hunks, ...file.hunks].sort((a, b) => a.start - b.start)
      same.modes = [...same.modes, ...file.modes]
      if (same.status === 'deleted') {
        same.status = file.status
        same.binary = file.binary
        same.mode = file.mode
        same.modeChanged = true
      } else same.binary = same.binary || file.binary
    }
    return files
  }

  it('comes out as one file, field by field, on 500 random diffs', () => {
    for (let i = 0; i < 500; i++) {
      const sections = Array.from({ length: 1 + next(20) }, section)
      assert.deepEqual(parseDiff(sections.join('')).files, merged(sections), sections.join(''))
    }
  })

  it('takes no longer for each file in a large diff', () => {
    const diff = Array.from(
      { length: 30_000 },
      (_, i) => `diff --git a/f${i} b/f${i}\n--- a/f${i}\n+++ b/f${i}\n@@ -1 +1 @@\n-a\n+b\n`,
    ).join('')
    const started = performance.now()
    assert.equal(parseDiff(diff).files.length, 30_000)
    assert.ok(performance.now() - started < 8_000, 'a search of the list for every file takes 20 s')
  })
})
