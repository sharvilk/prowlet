// The tracked-tree leak scan (scripts/leak-scan.mjs): every tracked text file is searched for the private needles
// with the package gate's own loader and matcher. The report names a path and a line, never a needle; it fails
// closed when the needles are required and absent, and passes with a notice when a fork gets none.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { nodeProcesses } from '../../src/ports/process.js'

const SCRIPT = join(import.meta.dirname, '..', '..', '..', 'scripts', 'leak-scan.mjs')

// Invented needles: the real private ones are never committed.
const NEEDLES = '# a comment\n\nzz-needle\n=ExactCase\nzz two words\n'

describe('the tracked-tree leak scan', () => {
  let tree: string

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true })
    writeFileSync(join(tree, path), text)
  }
  /** Tracks the files in a real repository, so `git ls-files` decides what is scanned. */
  const track = async () => {
    const git = (...args: string[]) =>
      nodeProcesses.run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: tree,
        env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null' },
        timeoutMs: 30_000,
      })
    await git('init', '-q')
    await git('add', '-A')
  }
  const scan = async (env: Record<string, string>, ...args: string[]) => {
    const out = await nodeProcesses.run('node', [SCRIPT, ...args, tree], {
      cwd: tree,
      env: { PATH: process.env.PATH ?? '', ...env },
      timeoutMs: 30_000,
    })
    return { code: out.exit.code, report: `${out.stdout}${out.stderr}` }
  }

  beforeEach(() => {
    tree = mkdtempSync(join(tmpdir(), 'prowlet-leak-scan-'))
  })
  afterEach(() => rmSync(tree, { recursive: true, force: true }))

  it('passes a tree that holds no needle', async () => {
    write('src/a.ts', 'export const a = 1\n')
    write('README.md', 'The exact case is not a needle, nor is exactcase.\n')
    await track()
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 0, out.report)
    assert.match(out.report, /leak-scan: ok, 2 files/)
  })

  it('fails on a needle in a tracked file, naming the path and line, never the needle', async () => {
    write('src/a.ts', 'line one\nthe ZZ-Needle is here\n')
    write('src/b.ts', 'clean\n')
    await track()
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 1)
    assert.match(out.report, /src\/a\.ts:2 matches a private needle/)
    assert.doesNotMatch(out.report, /zz-needle|src\/b\.ts/i)
  })

  it('matches a `=` needle case-sensitively and a phrase wrapped over comment lines', async () => {
    write('a.txt', 'an exactcase word\n')
    await track()
    assert.equal((await scan({ LEAK_SCAN_EXTRA: NEEDLES })).code, 0)
    write('b.ts', '// zz\n//   two\n// words\n')
    write('c.txt', 'an ExactCase word\n')
    await track()
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 1)
    assert.match(out.report, /b\.ts:1 matches/)
    assert.match(out.report, /c\.txt:1 matches/)
  })

  it('does not print a path that holds a needle', async () => {
    write('notes/zz-needle.md', 'plain\n')
    await track()
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 1)
    assert.doesNotMatch(out.report, /zz-needle/i)
  })

  it('skips an untracked file and a font, and counts a tracked file and a link inside the tree once each', async () => {
    write('src/a.ts', 'clean\n')
    writeFileSync(join(tree, 'font.woff2'), Buffer.from('wOF2\0\x01\x02', 'latin1'))
    symlinkSync('src/a.ts', join(tree, 'link.ts'))
    await track()
    write('untracked.txt', 'zz-needle\n')
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 0, out.report)
    assert.match(out.report, /ok, 2 files/)
  })

  it('refuses a picture that carries metadata, with needles or without, and never prints what it holds', async () => {
    const comment = Buffer.from('taken at zz-secret-place')
    const head = Buffer.from([0xff, 0xfe, 0, comment.length + 2])
    const stamped = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      head,
      comment,
      Buffer.from([0xff, 0xd9]),
    ])
    write('a.txt', 'clean\n')
    writeFileSync(join(tree, 'clean.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    writeFileSync(join(tree, 'photo.jpg'), stamped)
    await track()
    for (const env of [{ LEAK_SCAN_EXTRA: NEEDLES }, { REQUIRE_NEEDLES: 'false' }]) {
      const out = await scan(env)
      assert.equal(out.code, 1, out.report)
      assert.match(out.report, /leak-scan: photo\.jpg holds a comment\n/)
      assert.doesNotMatch(out.report, /secret-place|clean\.jpg/)
    }
    const { report } = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.match(report, /jpegtran -copy none .*optipng -strip all/, 'says how to take it out')
    rmSync(join(tree, 'photo.jpg'))
    await track()
    const clean = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(clean.code, 0, 'control: the clean one')
    assert.doesNotMatch(clean.report, /jpegtran/)
  })

  it('refuses a binary file of a kind it cannot read, whatever its name, with needles or without', async () => {
    write('a.txt', 'clean\n')
    // how a WebP and an iPhone's HEIC start, one of them named as if it were a JPEG
    writeFileSync(join(tree, 'photo.jpg'), Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1'))
    writeFileSync(join(tree, 'phone.heic'), Buffer.from('\0\0\0\x18ftypheic', 'latin1'))
    await track()
    for (const env of [{ LEAK_SCAN_EXTRA: NEEDLES }, { REQUIRE_NEEDLES: 'false' }]) {
      const out = await scan(env)
      assert.equal(out.code, 1, out.report)
      for (const name of ['photo\\.jpg', 'phone\\.heic']) {
        assert.match(
          out.report,
          new RegExp(`${name} is a binary file of a kind this scan cannot read`),
        )
      }
    }
  })

  it('looks for the needles in the bytes of a picture and a font, and prints neither the needle nor a line', async () => {
    write('a.txt', 'clean\n')
    const said = Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0 zz-needle ', 'latin1')
    const start = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, said.length + 2])
    writeFileSync(join(tree, 'photo.jpg'), Buffer.concat([start, said, Buffer.from([0xff, 0xd9])]))
    writeFileSync(join(tree, 'font.woff2'), Buffer.from('wOF2\0 zz-needle ', 'latin1'))
    await track()
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 1, out.report)
    for (const name of ['photo\\.jpg', 'font\\.woff2'])
      assert.match(out.report, new RegExp(`${name} holds a private needle in its bytes`))
    assert.doesNotMatch(out.report, /zz-needle/)
  })

  it('walks a folder that is not a repository, skipping node_modules, dist and the needle file', async () => {
    write('src/a.ts', 'clean\n')
    write('node_modules/x/index.js', 'zz-needle\n')
    write('dist/a.js', 'zz-needle\n')
    write('.leak-needles', NEEDLES)
    const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(out.code, 0, out.report)
    write('src/b.ts', 'zz-needle\n')
    assert.equal((await scan({ LEAK_SCAN_EXTRA: NEEDLES })).code, 1)
  })

  it('reads a symlink as its target text and path, and refuses one that is absolute or leaves the tree', async () => {
    write('src/a.ts', 'clean\n')
    symlinkSync('a.ts', join(tree, 'src', 'ok-link'))
    await track()
    const ok = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(ok.code, 0, ok.report)
    assert.match(ok.report, /ok, 2 files/)

    rmSync(join(tree, 'src', 'ok-link'))
    symlinkSync('zz-needle.ts', join(tree, 'src', 'needle-link'))
    await track()
    const text = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
    assert.equal(text.code, 1, 'the target text is scanned')
    assert.equal(text.report.includes('zz-needle'), false, 'and never printed')

    rmSync(join(tree, 'src', 'needle-link'))
    for (const target of ['/etc/hosts', '../../outside']) {
      symlinkSync(target, join(tree, 'src', 'bad-link'))
      await track()
      const out = await scan({ LEAK_SCAN_EXTRA: NEEDLES })
      assert.equal(out.code, 1, target)
      assert.match(
        out.report,
        /src\/bad-link is a symlink to (an absolute path|a path outside the tree)/,
      )
      rmSync(join(tree, 'src', 'bad-link'))
    }
  })

  it('fails closed: required needles that are absent, an empty tree, and an unknown option', async () => {
    write('a.txt', 'clean\n')
    await track()
    const flag = await scan({}, '--require-needles')
    assert.equal(flag.code, 2)
    assert.match(flag.report, /no private needles/)
    const env = await scan({ REQUIRE_NEEDLES: 'true' })
    assert.equal(env.code, 2)
    assert.equal((await scan({ LEAK_SCAN_EXTRA: NEEDLES }, '--nope')).code, 2)
    rmSync(join(tree, 'a.txt'))
    await track()
    assert.equal(
      (await scan({ LEAK_SCAN_EXTRA: NEEDLES })).code,
      2,
      'a scan of no files proves nothing',
    )
  })

  it('passes with a notice when there are no needles and none are required (a fork)', async () => {
    write('a.txt', 'zz-needle\n')
    await track()
    const out = await scan({ REQUIRE_NEEDLES: 'false' })
    assert.equal(out.code, 0, out.report)
    assert.match(out.report, /::notice::leak-scan: no private needles available/)
  })
})
