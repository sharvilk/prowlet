// The tarball gate (scripts/package-gate.mjs) and the staging script that feeds it. The rules are
// tried on planted files in both directions: each one must trip on what it is for, and the
// look-alikes that are ordinary code (a base64 class `B64`, the `C0` controls) must not. The last
// group stages the real package into a scratch folder and asks npm for the file list, so a stale or
// foreign file in what would be published fails here.

import assert from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { FONT_FILES, FONT_LICENCES } from '../../src/core/localApi.js'
import { ICON_STATES } from '../../src/core/menubar-model.js'
import { NODE_MINIMUM } from '../../src/core/nodeVersion.js'
import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
// The README that ships: docs/public/README.md where the repository keeps one beside its internal README, else the root one.
const BESIDE = join(ROOT, 'docs', 'public', 'README.md')
const SHIPPED_README = existsSync(BESIDE) ? BESIDE : join(ROOT, 'README.md')

type Input = {
  files: string[]
  read: (path: string) => string
  readBytes?: (path: string) => Buffer
  manifest: Record<string, unknown>
  needles?: string[]
  identity?: Identity
}
type Identity = { handle: string; repo: string; author: string; ownerName: string; fields: unknown }
type FolderOptions = { requireNeedles?: boolean; needleRoot?: string; identityRoot?: string }
type Gate = {
  checkPackage(input: Input): string[]
  identityOf(manifest: unknown): Identity
  loadIdentity(root?: string): Identity
  checkFolder(folder: string, env?: NodeJS.ProcessEnv, options?: FolderOptions): string[]
  packedFiles(folder: string, env?: NodeJS.ProcessEnv, needles?: string[]): string[]
  loadNeedles(env: NodeJS.ProcessEnv, root: string): string[]
  pictureProblem(bytes: Buffer): string | null
  TILE_STATES: string[]
  TILE_SIZES: number[]
}
type Stager = {
  stage(options: {
    out: string
    dist: string
    env?: NodeJS.ProcessEnv
    requireNeedles?: boolean
  }): string[]
}

const load = async <T>(script: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, 'scripts', script)).href)) as T

const LICENSE = readFileSync(join(ROOT, 'LICENSE'), 'utf8')
const NOTICE = readFileSync(join(ROOT, 'NOTICE'), 'utf8')
// The maintainer's name, handle and repository come from the committed identity file the gate judges against, never
// from a literal here and never from package.json, which is what the gate checks.
const ANCHOR = JSON.parse(readFileSync(join(ROOT, 'release-identity.json'), 'utf8')) as {
  repository: string
  handle: string
  author: string
  ownerName: string
}
const ROOT_MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  version: string
  author: string
  repository: { type: string; url: string }
  homepage: string
  bugs: { url: string }
  os?: string[]
}
const ROOT_VERSION = ROOT_MANIFEST.version
const OWNER = ANCHOR.author
const FIRST_NAME = ANCHOR.ownerName
const REPO_BASE = `https://github.com/${ANCHOR.repository}`
const REPO_URL = `git+${REPO_BASE}.git`
const HANDLE = ANCHOR.handle
const GOOD_README = '# PRowlet\n\nA background service. Install with `npm i -g prowlet@beta`.\n'
const REPOSITORY = { type: 'git', url: REPO_URL }
const HOMEPAGE = `${REPO_BASE}#readme`
const BUGS = { url: `${REPO_BASE}/issues` }
const GOOD_MANIFEST = {
  name: 'prowlet',
  version: '0.1.0-beta.1',
  license: 'Apache-2.0',
  repository: REPOSITORY,
  homepage: HOMEPAGE,
  bugs: BUGS,
}
// An invented needle: the real private ones are never committed.
const NEEDLE = 'zz-private-needle'
// The needles these tests run with: an invented one in the environment, which replaces the caller's own
// LEAK_SCAN_EXTRA and the `.leak-needles` file of a maintainer's clone, so no result here depends on them.
const ISOLATED = { ...process.env, LEAK_SCAN_EXTRA: NEEDLE }

/** A package.json text as the stage writes it: one field per line. */
const manifestText = (extra: Record<string, unknown>): string =>
  `${JSON.stringify({ ...GOOD_MANIFEST, ...extra }, null, 2)}\n`

/** A clean package, with the given files replaced or added. */
function pkg(
  over: { files?: Record<string, string>; manifest?: Record<string, unknown> } = {},
): Input {
  const contents: Record<string, string> = {
    'README.md': GOOD_README,
    LICENSE,
    'package.json': '{}',
    'bin/prowlet.mjs': '#!/usr/bin/env node\n',
    'dist/index.js': 'export const x = 1\n',
    ...over.files,
  }
  return {
    files: Object.keys(contents),
    read: (path) => contents[path] ?? '',
    manifest: { ...GOOD_MANIFEST, ...over.manifest },
  }
}

describe('the tarball gate rules for binary files', () => {
  let gate: Gate
  before(async () => {
    gate = await load<Gate>('package-gate.mjs')
  })
  const TILE = readFileSync(join(ROOT, 'src', 'menubar-tiles', 'idle-20.png'))

  /** A package holding the given bytes at each path, read as text and as bytes the way the gate does. */
  function withBytes(files: Record<string, Buffer>): Input {
    const base = pkg()
    return {
      ...base,
      files: [...base.files, ...Object.keys(files)],
      read: (path) => files[path]?.toString('utf8') ?? base.read(path),
      readBytes: (path) => files[path] ?? Buffer.from(base.read(path)),
    }
  }

  /** The picture with a text chunk added before its end, as a tool that stamps metadata would leave it. */
  function stamped(): Buffer {
    const end = TILE.length - 12
    const body = Buffer.from('Comment\0hello', 'latin1')
    const chunk = Buffer.alloc(12 + body.length)
    chunk.writeUInt32BE(body.length, 0)
    chunk.write('tEXt', 4, 'latin1')
    body.copy(chunk, 8)
    return Buffer.concat([TILE.subarray(0, end), chunk, TILE.subarray(end)])
  }

  it('passes a plain picture of the menu bar, though its bytes read as text would trip the text rules', () => {
    assert.deepEqual(gate.checkPackage(withBytes({ 'dist/menubar-tiles/idle-20.png': TILE })), [])
    const lookAlike = Buffer.concat([
      Buffer.from(`\0 R0 D-020 V4 S1 ${FIRST_NAME.toLowerCase()}\n`),
      Buffer.alloc(4),
    ])
    const asText = pkg({ files: { 'dist/core/notes.js': lookAlike.toString('utf8') } })
    assert.ok(
      gate.checkPackage(asText).some((p) => p.startsWith('binary:')),
      'control: the same bytes anywhere else are refused',
    )
  })

  it('refuses a picture with a text chunk, a picture that is cut short and bytes that are not a PNG', () => {
    const cases: [string, Buffer, RegExp][] = [
      ['a text chunk', stamped(), /"tEXt" chunk/],
      ['a cut picture', TILE.subarray(0, TILE.length - 5), /IEND/],
      ['bytes after the end', Buffer.concat([TILE, Buffer.from('trailing')]), /IEND/],
      ['not a PNG', Buffer.from('\0\0\0 not a png at all, but long enough'), /not a PNG/],
    ]
    for (const [name, bytes, why] of cases) {
      const problems = gate.checkPackage(withBytes({ 'dist/menubar-tiles/idle-20.png': bytes }))
      assert.ok(
        problems.some((p) => p.startsWith('binary:') && why.test(p)),
        `${name}: ${problems.join(' | ')}`,
      )
    }
  })

  /** A picture made of the given chunks (type and data), with the PNG signature; the gate does not read a checksum. */
  function png(chunks: [string, Buffer][]): Buffer {
    const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]
    for (const [type, data] of chunks) {
      const head = Buffer.alloc(8)
      head.writeUInt32BE(data.length, 0)
      head.write(type, 4, 'latin1')
      parts.push(head, data, Buffer.alloc(4))
    }
    return Buffer.concat(parts)
  }
  const IHDR: [string, Buffer] = ['IHDR', Buffer.alloc(13, 1)]
  const IDAT: [string, Buffer] = ['IDAT', Buffer.from([1, 2, 3, 0])]
  const IEND: [string, Buffer] = ['IEND', Buffer.alloc(0)]

  it('judges the structure of a picture: IHDR first, some IDAT, an empty IEND last, no chunk too big', () => {
    assert.equal(gate.pictureProblem(png([IHDR, IDAT, IEND])), null)
    assert.equal(gate.pictureProblem(png([IHDR, IDAT, IDAT, IEND])), null)
    const cases: [string, Buffer, RegExp][] = [
      ['IDAT before IHDR', png([IDAT, IHDR, IEND]), /IHDR/],
      ['no image data', png([IHDR, IEND]), /no image data/],
      [
        'IEND with a body',
        png([IHDR, IDAT, ['IEND', Buffer.from('xxxx')]]),
        /IEND chunk that is not empty/,
      ],
      ['a chunk over the cap', png([IHDR, ['IDAT', Buffer.alloc(70_000)], IEND]), /too big/],
      [
        'a chunk longer than the file',
        Buffer.concat([
          png([IHDR]),
          Buffer.from([0, 0xff, 0xff, 0xff, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0]),
        ]),
        /too big|IEND/,
      ],
    ]
    for (const [name, bytes, why] of cases) {
      const problem = gate.pictureProblem(bytes)
      assert.ok(problem !== null && why.test(problem), `${name}: ${String(problem)}`)
    }
  })

  it('refuses a picture with a bad structure under a tile name', () => {
    const problems = gate.checkPackage(
      withBytes({ 'dist/menubar-tiles/idle-20.png': png([IHDR, IEND]) }),
    )
    assert.ok(
      problems.some((p) => p.startsWith('binary:') && /no image data/.test(p)),
      problems.join(' | '),
    )
  })

  it("searches a picture's bytes for the private needles, and never repeats one", () => {
    const hidden = png([IHDR, ['IDAT', Buffer.from(`xx ${NEEDLE} xx`, 'latin1')], IEND])
    const problems = gate.checkPackage({
      ...withBytes({ 'dist/menubar-tiles/idle-20.png': hidden }),
      needles: [NEEDLE],
    })
    assert.ok(
      problems.some((p) => p.startsWith('needle:') && p.includes('idle-20.png')),
      problems.join(' | '),
    )
    assert.ok(problems.every((p) => !p.includes(NEEDLE)))
    const clean = gate.checkPackage({
      ...withBytes({ 'dist/menubar-tiles/idle-20.png': TILE }),
      needles: [NEEDLE],
    })
    assert.deepEqual(clean, [], 'control: a real picture with the needle configured is clean')
  })

  it('refuses a file under the pictures folder that is not an owl picture, even a text one', () => {
    for (const [path, text] of [
      ['dist/menubar-tiles/idle-20.png', 'plain text named like a picture'],
      ['dist/menubar-tiles/notes.txt', 'hello'],
      ['dist/menubar-tiles/idle-17.png', 'x'],
      ['dist/menubar-tiles/sub/idle-20.png', 'x'],
    ] as const) {
      const problems = gate.checkPackage(withBytes({ [path]: Buffer.from(text) }))
      assert.ok(
        problems.some((p) => p.startsWith('binary:') && p.includes(path)),
        `${path}: ${problems.join(' | ')}`,
      )
    }
  })

  it('allows exactly the twenty owl pictures by name: ten states at two sizes, as the source lists them', () => {
    assert.deepEqual(gate.TILE_STATES, [...ICON_STATES])
    assert.deepEqual(gate.TILE_SIZES, [20, 40])
    const files: Record<string, Buffer> = {}
    for (const state of gate.TILE_STATES) {
      for (const size of gate.TILE_SIZES) files[`dist/menubar-tiles/${state}-${size}.png`] = TILE
    }
    assert.equal(Object.keys(files).length, 20)
    assert.deepEqual(gate.checkPackage(withBytes(files)), [])
  })

  it('refuses a binary file anywhere but the pictures folder', () => {
    for (const path of [
      'dist/window/logo.png',
      'dist/core/help.js',
      'dist/menubar-tiles/a/b.png',
    ]) {
      const problems = gate.checkPackage(withBytes({ [path]: TILE }))
      assert.ok(
        problems.some((p) => p.startsWith('binary:') && p.includes(path)),
        path,
      )
    }
  })

  it("still judges a picture's path against the private needles", () => {
    const problems = gate.checkPackage({
      ...withBytes({ 'dist/menubar-tiles/zz-private-needle.png': TILE }),
      needles: [NEEDLE],
    })
    assert.ok(problems.some((p) => p.startsWith('needle:') && !p.includes(NEEDLE)))
  })
})

describe('the tarball gate rules', () => {
  let gate: Gate
  before(async () => {
    gate = await load<Gate>('package-gate.mjs')
  })

  it('passes a clean package', () => {
    assert.deepEqual(gate.checkPackage(pkg()), [])
  })

  it('rejects a path outside bin/, dist/, README.md, LICENSE, NOTICE and package.json', () => {
    for (const path of [
      'src/index.ts',
      'docs/public/README.md',
      'AGENTS.md',
      'tests/a.js',
      '.env',
    ]) {
      const problems = gate.checkPackage(pkg({ files: { [path]: 'x' } }))
      assert.ok(
        problems.some((p) => p.startsWith('path:') && p.includes(path)),
        path,
      )
    }
    assert.deepEqual(gate.checkPackage(pkg({ files: { NOTICE: 'PRowlet' } })), [])
  })

  it('rejects a source map or a declaration file in dist, and nothing else there', () => {
    for (const path of ['dist/index.js.map', 'dist/index.d.ts', 'dist/core/a.d.mts']) {
      const problems = gate.checkPackage(pkg({ files: { [path]: '{}' } }))
      assert.ok(
        problems.some((p) => p.startsWith('dist:') && p.includes(path)),
        path,
      )
    }
    assert.deepEqual(gate.checkPackage(pkg({ files: { 'dist/core/help.js': '// ok\n' } })), [])
  })

  it('does not read a bundled font as text when it has the woff2 signature, and refuses any other binary name', () => {
    const bytes = 'wOF2\u0000R3 P6 D-020 \u00ff'
    for (const font of FONT_FILES) {
      assert.deepEqual(
        gate.checkPackage(pkg({ files: { [`dist/window/${font}`]: bytes } })),
        [],
        font,
      )
    }
    for (const path of [
      'dist/window/other.woff2',
      'dist/window/fonts/sub/a.woff2',
      'dist/window/fonts/Mono-Bold.woff2',
      'dist/core/a.woff2',
    ]) {
      const problems = gate.checkPackage(pkg({ files: { [path]: bytes } }))
      assert.ok(
        problems.some((p) => p.startsWith('binary:') && p.includes(path)),
        path,
      )
    }
    const licence = 'dist/window/fonts/LICENSE-Inter.txt'
    assert.ok(
      gate
        .checkPackage(pkg({ files: { [licence]: '// see D-020\n' } }))
        .some((p) => p.startsWith('leak:') && p.includes(licence)),
      licence,
    )
  })

  it('reads a font name that does not start with the woff2 signature, and refuses it', () => {
    for (const font of FONT_FILES) {
      const path = `dist/window/${font}`
      const planted = gate.checkPackage(pkg({ files: { [path]: '// see D-020\n' } }))
      assert.ok(
        planted.some((p) => p.startsWith('font:') && p.includes(path)),
        `${path}: refused`,
      )
      assert.ok(
        planted.some((p) => p.startsWith('leak:') && p.includes(path)),
        `${path}: read as text`,
      )
    }
  })

  it('keeps its list of fonts equal to the one the window serves', async () => {
    const gateList = (await load<{ FONT_FILES: string[] }>('package-gate.mjs')).FONT_FILES
    assert.deepEqual([...gateList], [...FONT_FILES])
  })

  it('rejects a planning id or a private pointer in any packed text file', () => {
    const planted = [
      '// see D-020 for why',
      '// requirement R11 says so',
      '// ledger L-407',
      '// probe P-3',
      '// the red team found it',
      '// phase 4 only',
      '// see docs/internal/PRD.md',
      '// the 07-PATH-AND-PHASES plan',
      `// ${REPO_BASE}`,
      '// the finding F3',
      '// the fix for V1',
      '// probe P5 measured it',
      '// plan item P13',
      '// red-team finding L4',
      '// the red-team verdict',
      '// plan-review note',
      '// question Q3',
      '// security finding S-4 and C-31',
      '// see src/core/README.md',
      '// the README explains it',
    ]
    for (const line of planted) {
      const problems = gate.checkPackage(pkg({ files: { 'dist/core/x.js': `${line}\n` } }))
      assert.ok(
        problems.some((p) => p.startsWith('leak:') && p.includes('dist/core/x.js:1')),
        line,
      )
    }
  })

  it('does not trip on the look-alikes that are ordinary code', () => {
    const ordinary = [
      "const B64 = '[A-Za-z0-9+/]+={0,2}'",
      '// the C0 and C1 controls',
      '// finds F1 and F2, then relabels from F0',
      '// a 0x7F byte, CR2032 battery, SHA256, R2D2 and H264 are not ids',
      'const phase = 1 // the phases of the moon',
      '// SHA256 digests and the phase of the build',
      "const src = 'src/main/kotlin'",
    ]
    for (const line of ordinary) {
      assert.deepEqual(
        gate.checkPackage(pkg({ files: { 'dist/core/x.js': `${line}\n` } })),
        [],
        line,
      )
    }
  })

  it('runs the private needles over every packed file, the manifest description included', () => {
    const files = {
      'dist/core/x.js': `// the ${NEEDLE.toUpperCase()} is here\n`,
      'package.json': `{"description":"${NEEDLE}"}`,
      'README.md': `${GOOD_README}Mentions Zz-Private-Needle.\n`,
    }
    const problems = gate.checkPackage({ ...pkg({ files }), needles: [NEEDLE] })
    for (const path of ['dist/core/x.js:1', 'package.json:1', 'README.md:']) {
      assert.ok(
        problems.some((p) => p.startsWith('needle:') && p.includes(path)),
        path,
      )
    }
    assert.equal(
      problems.some((p) => p.includes(NEEDLE)),
      false,
      'a report never repeats the needle',
    )
    assert.deepEqual(gate.checkPackage({ ...pkg({ files }), needles: [] }), [])
  })

  it('rejects a .ts or .md file inside dist', () => {
    for (const path of ['dist/core/x.ts', 'dist/NOTES.md']) {
      assert.ok(
        gate.checkPackage(pkg({ files: { [path]: 'x' } })).some((p) => p.startsWith('dist:')),
        path,
      )
    }
  })

  it('allows the owner name in the LICENSE, the NOTICE and the package.json author only', () => {
    assert.ok(LICENSE.includes(FIRST_NAME), 'control: the LICENSE does name the maintainer')
    assert.ok(NOTICE.includes(FIRST_NAME), 'control: the NOTICE does name the maintainer')
    assert.deepEqual(gate.checkPackage(pkg()), [])
    assert.deepEqual(gate.checkPackage(pkg({ files: { NOTICE } })), [], 'the real NOTICE ships')
    const withAuthor = { files: { 'package.json': manifestText({ author: OWNER }) } }
    assert.deepEqual(gate.checkPackage(pkg({ ...withAuthor, manifest: { author: OWNER } })), [])
    for (const path of ['bin/x.mjs', 'dist/core/x.js', 'README.md']) {
      const problems = gate.checkPackage(pkg({ files: { [path]: `// by ${FIRST_NAME}\n` } }))
      assert.ok(
        problems.some((p) => p.startsWith('leak:') && p.includes('owner name')),
        path,
      )
    }
  })

  it('rejects the owner name in any package.json field but the author', () => {
    for (const field of ['name', 'description', 'keywords', 'contributors', 'config']) {
      const value = field === 'keywords' ? [FIRST_NAME.toLowerCase()] : `by ${OWNER}`
      const text = manifestText({ author: OWNER, [field]: value })
      const problems = gate.checkPackage(pkg({ files: { 'package.json': text } }))
      assert.ok(
        problems.some(
          (p) =>
            p.startsWith('leak:') && p.includes(`package.json field ${field} carries owner name`),
        ),
        field,
      )
    }
    const sameLine = JSON.stringify({ author: OWNER, description: FIRST_NAME })
    const problems = gate.checkPackage(pkg({ files: { 'package.json': sameLine } }))
    assert.ok(problems.some((p) => p.startsWith('leak:') && p.includes('owner name')))
  })

  it('rejects a contact line in the NOTICE: an email address or a URL, but not the licence URL', () => {
    assert.ok(
      NOTICE.includes('http://www.apache.org/licenses/LICENSE-2.0'),
      'control: it has the URL',
    )
    for (const line of [
      'Contact: alice.smith@example.com',
      'Questions: https://example.com/prowlet',
      'See http://example.org/help)',
      'Site: www.example.com',
      'Docs at example.com/path',
      'Mail: a.b@example.co.uk',
    ]) {
      const problems = gate.checkPackage(pkg({ files: { NOTICE: `${NOTICE}${line}\n` } }))
      assert.ok(
        problems.some(
          (p) => p.startsWith('leak:') && p.includes('NOTICE:') && p.includes('contact'),
        ),
        line,
      )
    }
  })

  it('accepts the licence URL in its http and https forms in the NOTICE', () => {
    for (const url of [
      'http://www.apache.org/licenses/LICENSE-2.0',
      'https://www.apache.org/licenses/LICENSE-2.0',
    ]) {
      assert.deepEqual(gate.checkPackage(pkg({ files: { NOTICE: `${NOTICE}${url}\n` } })), [], url)
    }
  })

  it('rejects a package.json key that holds the owner name, not only a value', () => {
    for (const key of [FIRST_NAME.toLowerCase(), `config-${FIRST_NAME}`]) {
      const text = manifestText({ author: OWNER, [key]: 'x' })
      const problems = gate.checkPackage(pkg({ files: { 'package.json': text } }))
      assert.ok(
        problems.some((p) => p.includes(`package.json field ${key} carries owner name`)),
        key,
      )
    }
  })

  it('accepts only the plain name as the author: no contact line', () => {
    for (const author of [
      `${OWNER} <alice@example.com>`,
      `${OWNER} (https://example.com)`,
      { name: OWNER, email: 'alice@example.com' },
      'Someone Else',
    ]) {
      const problems = gate.checkPackage(
        pkg({ files: { 'package.json': manifestText({ author }) }, manifest: { author } }),
      )
      assert.ok(
        problems.some((p) => p.startsWith('manifest:') && p.includes('author')),
        JSON.stringify(author),
      )
    }
  })

  it('keeps the changelog and the release notes out of the package', () => {
    for (const path of ['CHANGELOG.md', 'RELEASING.md']) {
      const problems = gate.checkPackage(pkg({ files: { [path]: '# x\n' } }))
      assert.ok(
        problems.some((p) => p.startsWith('path:') && p.includes(path)),
        path,
      )
    }
  })

  it('rejects relative links in the README', () => {
    for (const link of ['docs/internal/PRD.md', 'AGENTS.md', '../x.md', 'LICENSE']) {
      const problems = gate.checkPackage(pkg({ files: { 'README.md': `[a](${link})\n` } }))
      assert.ok(
        problems.some((p) => p.startsWith('readme-link:')),
        link,
      )
    }
    const fine = '[npm](https://www.npmjs.com/) and [here](#install) and a `prowlet init` span\n'
    assert.deepEqual(gate.checkPackage(pkg({ files: { 'README.md': fine } })), [])
  })

  it('rejects a LICENSE that is not Apache 2.0 with the copyright line', () => {
    const rights = `Copyright (c) 2026 ${OWNER}. All rights reserved.\n`
    assert.ok(
      gate.checkPackage(pkg({ files: { LICENSE: rights } })).some((p) => p.startsWith('license:')),
    )
    const unsigned = LICENSE.replace(`Copyright 2026 ${OWNER}`, 'Copyright [yyyy] [name]')
    assert.ok(
      gate
        .checkPackage(pkg({ files: { LICENSE: unsigned } }))
        .some((p) => p.includes('copyright line')),
    )
  })

  it('rejects a private package and another licence', () => {
    for (const manifest of [{ private: true }, { license: 'UNLICENSED' }, { license: 'MIT' }]) {
      const problems = gate.checkPackage(pkg({ manifest }))
      assert.ok(
        problems.some((p) => p.startsWith('manifest:')),
        JSON.stringify(manifest),
      )
    }
  })

  it('requires the repository, homepage and bugs fields to be exactly the publishing repository', () => {
    const wrong: Record<string, unknown>[] = [
      { repository: undefined },
      { homepage: undefined },
      { bugs: undefined },
      { repository: 'https://example.com/x' },
      { repository: { type: 'git', url: REPO_URL.replace(HANDLE, HANDLE.toUpperCase()) } },
      { repository: { type: 'git', url: REPO_URL.replace(/\.git$/, '') } },
      { homepage: REPO_BASE },
      { bugs: { email: 'a@b.c' } },
      { bugs: `${REPO_BASE}/issues` },
    ]
    for (const manifest of wrong) {
      const problems = gate.checkPackage(pkg({ manifest }))
      assert.ok(
        problems.some((p) => p.startsWith('manifest:')),
        JSON.stringify(manifest),
      )
    }
  })

  it("lets the README show the repository's own pictures by their full address, and nothing that looks like it", () => {
    const repo = REPO_BASE.replace('https://github.com/', '')
    const raw = `https://raw.githubusercontent.com/${repo}/main/docs/images`
    const judge = (path: string, text: string): string[] =>
      gate.checkPackage(pkg({ files: { [path]: `${text}\n` } }))
    assert.ok(raw.includes(HANDLE), 'control: the address names the owner handle')
    assert.deepEqual(
      judge('README.md', `![The window](${raw}/home.jpg) and ![](${raw}/pull-2.jpg)`),
      [],
    )
    for (const [path, text] of [
      ['README.md', `[a link](${raw}/home.jpg)`],
      ['README.md', `${raw}/home.jpg`],
      ['README.md', `![x](${raw}/home.jpg?a=1)`],
      ['README.md', `![x](${raw}/../../x.jpg)`],
      ['README.md', `![x](${raw}/deep/home.jpg)`],
      ['README.md', `![x](${raw}/notes.md)`],
      ['README.md', `![x](${raw.replace('/main/', '/other/')}/home.jpg)`],
      ['README.md', `![x](${raw.replace(repo, `${repo}-private`)}/home.jpg)`],
      [
        'README.md',
        `![x](${raw.replace('raw.githubusercontent', 'rawxgithubusercontent')}/home.jpg)`,
      ],
      ['README.md', `![by ${HANDLE}](${raw}/home.jpg)`],
      ['dist/core/x.js', `// ![x](${raw}/home.jpg)`],
    ] as const) {
      assert.ok(
        judge(path, text).some((p) => p.startsWith('leak:') && p.includes(path)),
        `${path}: ${text}`,
      )
    }
  })

  it('lets exactly those three values through the name and contact rules, nowhere else', () => {
    const text = manifestText({ author: OWNER })
    assert.ok(text.includes(HANDLE), 'control: the manifest text does name the owner handle')
    assert.deepEqual(
      gate.checkPackage(pkg({ files: { 'package.json': text }, manifest: { author: OWNER } })),
      [],
    )
    for (const extra of [
      { description: `see github.com/${HANDLE}/other` },
      { description: `by ${FIRST_NAME}` },
      { description: 'mail a@b.co' },
      { keywords: ['https://example.com/x'] },
      { repository: { type: 'git', url: REPO_URL.replace(/\.git$/, '-fork.git') } },
    ]) {
      const bad = pkg({
        files: { 'package.json': manifestText({ author: OWNER, ...extra }) },
        manifest: { author: OWNER },
      })
      assert.ok(
        gate.checkPackage(bad).some((p) => p.startsWith('leak:') && p.includes('package.json')),
        JSON.stringify(extra),
      )
    }
    for (const path of ['bin/x.mjs', 'dist/core/x.js', 'README.md']) {
      const line = `// ${REPO_BASE}\n`
      const problems = gate.checkPackage(pkg({ files: { [path]: line } }))
      assert.ok(
        problems.some((p) => p.startsWith('leak:') && p.includes(path)),
        path,
      )
    }
  })

  it('never repeats a needle in any problem line, whichever rule reports it', () => {
    const text = manifestText({
      author: OWNER,
      homepage: `https://example.com/${NEEDLE}`,
      bugs: { url: `https://example.com/${NEEDLE}/issues` },
      contributors: [`a@${NEEDLE}.example`],
    })
    const problems = gate.checkPackage({
      files: ['README.md', 'LICENSE', 'NOTICE', 'package.json', `dist/${NEEDLE}.js`],
      read: (path) =>
        ({
          'README.md': `[x](${NEEDLE}/page.md)\n`,
          LICENSE,
          NOTICE: `${NOTICE}See https://${NEEDLE}.example/x\n`,
          'package.json': text,
        })[path] ?? '',
      manifest: { ...GOOD_MANIFEST, license: NEEDLE.toUpperCase() },
      needles: [NEEDLE],
    })
    for (const rule of ['needle:', 'leak:', 'readme-link:', 'manifest:']) {
      assert.ok(
        problems.some((p) => p.startsWith(rule)),
        `control: a ${rule} problem is reported`,
      )
    }
    assert.ok(problems.some((p) => p.includes('<private needle>')))
    for (const problem of problems)
      assert.equal(problem.toLowerCase().includes(NEEDLE), false, problem)
  })

  it('reports a needle in package.json at its real line, with the exempt fields in place', () => {
    const text = manifestText({ author: OWNER, engines: { node: NEEDLE } })
    const lines = text.split('\n')
    const real = lines.findIndex((l) => l.includes(NEEDLE)) + 1
    assert.ok(lines.findIndex((l) => l.includes('"repository"')) < real, 'control: after them')
    const files = { 'package.json': text }
    const problems = gate.checkPackage({ ...pkg({ files }), needles: [NEEDLE] })
    assert.ok(
      problems.includes(`needle: package.json:${real} matches a private needle`),
      `${problems}`,
    )
    const twice = text.replace('"license"', `"homepage": "https://example.com/x",\n  "license"`)
    assert.ok(
      gate
        .checkPackage(pkg({ files: { 'package.json': twice } }))
        .some((p) => p.startsWith('leak:') && p.includes('package.json:')),
      'a duplicate key with another value is not exempt',
    )
  })

  it('matches a phrase split across lines or spaced oddly, and honours = and # lines', () => {
    const run = (needle: string, text: string): string[] =>
      gate.checkPackage({
        ...pkg({ files: { 'dist/core/x.js': `// first\n${text}\n` } }),
        needles: [needle],
      })
    const at = ['needle: dist/core/x.js:2 matches a private needle']
    assert.deepEqual(run('two words', '// two\n// words'), at, 'comment slashes between')
    assert.deepEqual(
      run('two words', '/**\n * two\n * words\n */'),
      at.map((l) => l.replace(':2', ':3')),
    )
    assert.deepEqual(run('two words', '> two\n> words'), at)
    assert.deepEqual(run('two words', '# two\n  # words'), at)
    assert.deepEqual(run('two words', '// two\nwords'), at)
    assert.deepEqual(run('two words', 'a\nb two\nxwords'), [], 'control: another word between')
    const hit = run('two words', 'a two\nwords b')
    assert.deepEqual(hit, ['needle: dist/core/x.js:2 matches a private needle'])
    assert.equal(run('two words', 'TWO   WORDS').length, 1)
    assert.equal(run('=Two Words', 'two words').length, 0, 'an = line is case-sensitive')
    assert.equal(run('=Two Words', 'Two  Words').length, 1)
    assert.equal(run('=two', 'two').length, 1, 'the = is not part of the needle')
  })

  it('maps a match to its line after astral characters, and drops empty = lines', () => {
    const text = '// 😀😀😀😀\n😀 a 😀 x\n😀😀 zz-private-needle\n'
    const problems = gate.checkPackage({
      ...pkg({ files: { 'dist/core/x.js': text } }),
      needles: [NEEDLE],
    })
    assert.deepEqual(problems, ['needle: dist/core/x.js:3 matches a private needle'])
    assert.deepEqual(gate.checkPackage({ ...pkg(), needles: ['=', '=  '] }), [])
  })

  it('redacts overlapping needles whole, with no fragment of either left', () => {
    const problems = gate.checkPackage({
      ...pkg({ files: { 'dist/foo bar baz.js': 'x\n' } }),
      needles: ['foo bar', 'bar baz'],
    })
    assert.ok(problems.length >= 2)
    for (const problem of problems) assert.equal(/foo|bar|baz/.test(problem), false, problem)
  })

  it('does not exempt a repository value with whitespace inside the URL', () => {
    const spaced = manifestText({ author: OWNER }).replace('"https://', '"https: //')
    assert.ok(spaced.includes('https: //'), 'control: the text was altered')
    const problems = gate.checkPackage(pkg({ files: { 'package.json': spaced } }))
    assert.ok(problems.some((p) => p.startsWith('leak:') && p.includes('package.json:')))
  })

  it('runs the needles over the packed paths too', () => {
    const problems = gate.checkPackage({
      ...pkg({ files: { [`dist/core/${NEEDLE}.js`]: 'x\n' } }),
      needles: [NEEDLE],
    })
    assert.ok(problems.some((p) => p.startsWith('needle:') && p.includes('packed path')))
    assert.equal(problems.join('\n').includes(NEEDLE), false)
  })

  it('loads needles from LEAK_SCAN_EXTRA first, else from .leak-needles, one literal per line', () => {
    const root = mkdtempSync(join(tmpdir(), 'prowlet-needles-'))
    try {
      assert.deepEqual(gate.loadNeedles({}, root), [], 'neither source: none')
      writeFileSync(join(root, '.leak-needles'), `# a comment\nfile one\n\n  ${NEEDLE}  \n`)
      assert.deepEqual(gate.loadNeedles({}, root), ['file one', NEEDLE])
      assert.deepEqual(gate.loadNeedles({ LEAK_SCAN_EXTRA: '  \n' }, root), ['file one', NEEDLE])
      assert.deepEqual(gate.loadNeedles({ LEAK_SCAN_EXTRA: 'env a\r\nenv.b\n' }, root), [
        'env a',
        'env.b',
      ])
      const problems = gate.checkPackage({
        ...pkg({ files: { 'dist/core/x.js': '// env-b\n' } }),
        needles: gate.loadNeedles({ LEAK_SCAN_EXTRA: 'env.b' }, root),
      })
      assert.deepEqual(problems, [], 'a needle is a literal, not a pattern')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the staged package', () => {
  let scratch: string
  let dist: string
  let out: string
  let gate: Gate
  let stager: Stager

  before(async () => {
    gate = await load<Gate>('package-gate.mjs')
    stager = await load<Stager>('stage-package.mjs')
    scratch = mkdtempSync(join(tmpdir(), 'prowlet-stage-test-'))
    dist = join(scratch, 'dist')
    out = join(scratch, 'stage')
    const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
    const built = await nodeProcesses.run(
      process.execPath,
      [tsc, '-p', join(ROOT, 'tsconfig.build.json'), '--outDir', dist],
      { cwd: ROOT, env: { PATH: process.env.PATH }, timeoutMs: 180_000 },
    )
    assert.equal(built.exit.code, 0, built.stdout + built.stderr)
    // `pnpm build` copies the window's page beside the compiled code; the staged package must carry it.
    const copied = await nodeProcesses.run(
      process.execPath,
      [join(ROOT, 'scripts', 'copy-window.mjs'), '--out', dist],
      { cwd: ROOT, env: { PATH: process.env.PATH }, timeoutMs: 60_000 },
    )
    assert.equal(copied.exit.code, 0, copied.stdout + copied.stderr)
  })
  after(() => rmSync(scratch, { recursive: true, force: true }))

  const files = (folder: string): string[] =>
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(folder, join(entry.parentPath, entry.name)))

  it('stages the public README, the licence and a manifest without scripts, and passes the gate', () => {
    assert.deepEqual(stager.stage({ out, dist, env: ISOLATED }), [])
    assert.equal(readFileSync(join(out, 'README.md'), 'utf8'), readFileSync(SHIPPED_README, 'utf8'))
    if (SHIPPED_README !== join(ROOT, 'README.md')) {
      assert.notEqual(
        readFileSync(join(out, 'README.md'), 'utf8'),
        readFileSync(join(ROOT, 'README.md'), 'utf8'),
        'where the repository README is the internal one, it must not be what ships',
      )
    }
    assert.equal(readFileSync(join(out, 'LICENSE'), 'utf8'), LICENSE)
    assert.equal(readFileSync(join(out, 'NOTICE'), 'utf8'), NOTICE)
    const manifest = JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >
    for (const gone of ['scripts', 'devDependencies', 'packageManager', 'private']) {
      assert.equal(gone in manifest, false, gone)
    }
    assert.equal(manifest.license, 'Apache-2.0')
    assert.equal(manifest.author, OWNER)
    assert.deepEqual(manifest.os, ['darwin', 'linux'], 'the staged package keeps its platform list')
    assert.deepEqual(manifest.repository, REPOSITORY)
    assert.equal(manifest.homepage, HOMEPAGE)
    assert.deepEqual(manifest.bugs, BUGS)
    assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length >= 3, 'keywords')
    assert.equal(manifest.version, ROOT_VERSION)
    assert.deepEqual(manifest.publishConfig, { access: 'public', tag: 'beta' })
    assert.equal(
      manifest.engines && (manifest.engines as { node: string }).node,
      `>=${NODE_MINIMUM.replace(/\.0$/, '')}`,
    )
  })

  it('agrees with npm: the packed list is bin/, dist/ and the four files, and nothing else', () => {
    const expected = [
      ...files(join(out, 'bin')).map((f) => `bin/${f}`),
      ...files(join(out, 'dist')).map((f) => `dist/${f}`),
      'LICENSE',
      'NOTICE',
      'README.md',
      'package.json',
    ].sort()
    assert.deepEqual(gate.packedFiles(out), expected)
    assert.ok(expected.includes('bin/prowlet.mjs') && expected.includes('bin/node-version.mjs'))
    assert.ok(expected.some((f) => f.startsWith('dist/core/')))
    // The window's page ships: each file the service reads, in the folder it reads from.
    for (const file of [
      'index.html',
      'window.css',
      'owl.css',
      'home.css',
      'lists.css',
      'pull.css',
      'screens.css',
      'parts.js',
      'icons.js',
      'owl.js',
      'app.js',
      'render.js',
      'home.js',
      'lists.js',
      'pull.js',
      'ask.js',
      'screens.js',
      'memory.js',
      'favicon.svg',
      ...FONT_FILES,
      ...FONT_LICENCES,
    ]) {
      assert.ok(expected.includes(`dist/window/${file}`), `dist/window/${file} is packed`)
    }
    assert.ok(
      !expected.some((file) => file.startsWith('dist/window/') && file.endsWith('.md')),
      'the window folder README stays in the source, not the package',
    )
    // The menu bar's owl pictures ship: every state at every size, and no README with them.
    const states = [...ICON_STATES]
    for (const state of states) {
      for (const size of [20, 40]) {
        const file = `dist/menubar-tiles/${state}-${size}.png`
        assert.ok(expected.includes(file), `${file} is packed`)
      }
    }
    assert.equal(expected.filter((f) => f.startsWith('dist/menubar-tiles/')).length, 20)
    assert.ok(
      !expected.some((file) => file.startsWith('dist/menubar-tiles/') && file.endsWith('.md')),
      'the pictures folder README stays in the source, not the package',
    )
  })

  it('fails when a planning id, a source map or a stray file is planted in what would ship', () => {
    const copy = join(scratch, 'planted')
    cpSync(out, copy, { recursive: true })
    assert.deepEqual(gate.checkFolder(copy, ISOLATED), [])

    const target = join(copy, 'dist', 'core', 'help.js')
    const original = readFileSync(target, 'utf8')
    writeFileSync(target, `// the D-020 decision\n${original}`)
    assert.ok(
      gate
        .checkFolder(copy, ISOLATED)
        .some((p) => p.includes('dist/core/help.js:1') && p.includes('decision id')),
    )

    writeFileSync(target, `// the C0 controls and a B64 class\n${original}`)
    assert.deepEqual(gate.checkFolder(copy, ISOLATED), [], 'look-alikes pass')
    writeFileSync(target, original)

    writeFileSync(join(copy, 'dist', 'index.js.map'), '{}')
    assert.ok(gate.checkFolder(copy, ISOLATED).some((p) => p.startsWith('dist:')))
    rmSync(join(copy, 'dist', 'index.js.map'))

    mkdirSync(join(copy, 'bin', 'x'))
    writeFileSync(join(copy, 'bin', 'x', 'ok.mjs'), '')
    assert.deepEqual(gate.checkFolder(copy, ISOLATED), [], 'a file under bin/ is allowed')
  })

  it('catches a needle planted through LEAK_SCAN_EXTRA, and refuses to run with none when required', () => {
    const copy = join(scratch, 'needled')
    cpSync(out, copy, { recursive: true })
    const env = { ...process.env, LEAK_SCAN_EXTRA: NEEDLE }
    assert.deepEqual(gate.checkFolder(copy, env, { requireNeedles: true }), [])
    const target = join(copy, 'dist', 'core', 'help.js')
    writeFileSync(target, `// ${NEEDLE}\n${readFileSync(target, 'utf8')}`)
    assert.ok(
      gate
        .checkFolder(copy, env)
        .some((p) => p.startsWith('needle:') && p.includes('dist/core/help.js:1')),
    )
    assert.deepEqual(
      gate.checkFolder(
        copy,
        { ...process.env, LEAK_SCAN_EXTRA: '' },
        {
          needleRoot: scratch,
        },
      ),
      [],
      'without needles only the shape rules run',
    )

    const bare = { ...process.env, LEAK_SCAN_EXTRA: '' }
    const options = { requireNeedles: true, needleRoot: scratch }
    assert.deepEqual(gate.checkFolder(out, bare, options), [
      'needles: no private leak needles configured: set LEAK_SCAN_EXTRA or create .leak-needles',
    ])
  })

  it('records in the staging marker whether the private needles were checked', () => {
    const target = join(scratch, 'marked')
    const env = { ...process.env, LEAK_SCAN_EXTRA: NEEDLE }
    assert.deepEqual(stager.stage({ out: target, dist, env, requireNeedles: true }), [])
    assert.match(readFileSync(join(target, '.prowlet-stage'), 'utf8'), /private-needles=checked\n$/)
  })

  it('exits 1 with a needle in the folder and the option wired through the command line', async () => {
    const run = (args: string[], needle: string) =>
      nodeProcesses.run(process.execPath, [join(ROOT, 'scripts', 'package-gate.mjs'), ...args], {
        cwd: ROOT,
        env: { PATH: process.env.PATH, LEAK_SCAN_EXTRA: needle },
        timeoutMs: 60_000,
      })
    const clean = await run(['--require-needles', out], NEEDLE)
    assert.deepEqual(clean.exit, { code: 0, signal: null }, clean.stderr)
    const copy = join(scratch, 'cli-needled')
    cpSync(out, copy, { recursive: true })
    const target = join(copy, 'dist', 'core', 'help.js')
    writeFileSync(target, `// ${NEEDLE}\n${readFileSync(target, 'utf8')}`)
    const caught = await run(['--require-needles', copy], NEEDLE)
    assert.deepEqual(caught.exit, { code: 1, signal: null })
    assert.match(caught.stderr, /needle: dist\/core\/help\.js:1/)
    assert.equal(caught.stderr.includes(NEEDLE), false, 'the needle is not echoed')
  })

  it('wires --require-needles through both commands: exactly one needles line, exit 1', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'prowlet-noneedles-')))
    try {
      mkdirSync(join(root, 'scripts'))
      for (const script of ['package-gate.mjs', 'stage-package.mjs', 'release-identity.mjs'])
        cpSync(join(ROOT, 'scripts', script), join(root, 'scripts', script))
      // The gate reads whose package this is from the identity file beside its scripts.
      cpSync(join(ROOT, 'release-identity.json'), join(root, 'release-identity.json'))
      const env = { PATH: process.env.PATH, LEAK_SCAN_EXTRA: '' }
      const line =
        'needles: no private leak needles configured: set LEAK_SCAN_EXTRA or create .leak-needles'
      const gateRun = await nodeProcesses.run(
        process.execPath,
        [join(root, 'scripts', 'package-gate.mjs'), '--require-needles', out],
        { cwd: root, env, timeoutMs: 60_000 },
      )
      assert.deepEqual(gateRun.exit, { code: 1, signal: null })
      assert.equal(gateRun.stderr, `package-gate: ${line}\n`)
      const target = join(root, 'out')
      const stageRun = await nodeProcesses.run(
        process.execPath,
        [
          join(root, 'scripts', 'stage-package.mjs'),
          '--require-needles',
          '--out',
          target,
          '--dist',
          dist,
        ],
        { cwd: root, env, timeoutMs: 60_000 },
      )
      assert.deepEqual(stageRun.exit, { code: 1, signal: null })
      assert.equal(stageRun.stderr, `stage: ${line}\n`)
      assert.equal(existsSync(target), false, 'nothing is staged when the check cannot run')
      const loose = await nodeProcesses.run(
        process.execPath,
        [join(root, 'scripts', 'package-gate.mjs'), out],
        { cwd: root, env, timeoutMs: 60_000 },
      )
      assert.deepEqual(loose.exit, { code: 0, signal: null }, 'control: without the flag it runs')
      assert.match(loose.stderr, /private needles were not checked/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('runs its command line when started through a symlinked path', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'prowlet-symlink-')))
    try {
      const real = join(base, 'real')
      mkdirSync(join(real, 'scripts'), { recursive: true })
      for (const script of ['package-gate.mjs', 'stage-package.mjs', 'release-identity.mjs'])
        cpSync(join(ROOT, 'scripts', script), join(real, 'scripts', script))
      symlinkSync(real, join(base, 'link'))
      const env = { PATH: process.env.PATH, LEAK_SCAN_EXTRA: '' }
      const line =
        'needles: no private leak needles configured: set LEAK_SCAN_EXTRA or create .leak-needles'
      const run = (script: string, args: string[]) =>
        nodeProcesses.run(process.execPath, [join(base, 'link', 'scripts', script), ...args], {
          cwd: base,
          env,
          timeoutMs: 60_000,
        })
      const gateRun = await run('package-gate.mjs', ['--require-needles', out])
      assert.deepEqual(gateRun.exit, { code: 1, signal: null })
      assert.equal(gateRun.stderr, `package-gate: ${line}\n`)
      const stageRun = await run('stage-package.mjs', ['--require-needles', '--dist', dist])
      assert.deepEqual(stageRun.exit, { code: 1, signal: null })
      assert.equal(stageRun.stderr, `stage: ${line}\n`)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  /** Makes `root` a repository with every file in it tracked. */
  const track = async (root: string): Promise<void> => {
    for (const args of [
      ['init', '-q'],
      ['add', '-A', '-f'],
    ]) {
      const done = await nodeProcesses.run('git', args, {
        cwd: root,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' },
        timeoutMs: 30_000,
      })
      assert.equal(done.exit.code, 0, done.stderr)
    }
  }

  it('refuses to stage a file git does not track, ignored or not, and a folder git cannot read', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'prowlet-untracked-')))
    try {
      mkdirSync(join(root, 'scripts'))
      for (const script of ['package-gate.mjs', 'stage-package.mjs', 'release-identity.mjs'])
        cpSync(join(ROOT, 'scripts', script), join(root, 'scripts', script))
      for (const name of ['bin', 'LICENSE', 'NOTICE', 'package.json', 'release-identity.json'])
        cpSync(join(ROOT, name), join(root, name), { recursive: true })
      cpSync(SHIPPED_README, join(root, 'README.md'))
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n')
      writeFileSync(join(root, '.gitignore'), 'ignored.mjs\n')
      const target = join(root, 'out')
      const stageIt = () =>
        nodeProcesses.run(
          process.execPath,
          [join(root, 'scripts', 'stage-package.mjs'), '--out', target, '--dist', dist],
          { cwd: root, env: { PATH: process.env.PATH, LEAK_SCAN_EXTRA: '' }, timeoutMs: 60_000 },
        )

      const noGit = await stageIt()
      assert.deepEqual(noGit.exit, { code: 1, signal: null })
      assert.match(noGit.stderr, /git cannot list the files it tracks here/)
      assert.equal(existsSync(target), false)

      await track(root)
      for (const path of ['bin/extra.mjs', 'bin/ignored.mjs', 'src/new.ts']) {
        writeFileSync(join(root, path), '\n')
        const ran = await stageIt()
        assert.deepEqual(ran.exit, { code: 1, signal: null }, path)
        assert.match(ran.stderr, new RegExp(`untracked: ${path} is not tracked by git`))
        assert.equal(existsSync(target), false, 'nothing is staged')
        rmSync(join(root, path))
      }
      // a file outside what the package is made of is no matter, nor what the Finder leaves in a folder
      writeFileSync(join(root, 'notes.txt'), 'x\n')
      writeFileSync(join(root, 'bin', '.DS_Store'), 'x')
      const clean = await stageIt()
      assert.deepEqual(clean.exit, { code: 0, signal: null }, clean.stderr)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('says the needles were not checked in the marker and the ready line when none are set', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'prowlet-notchecked-')))
    try {
      mkdirSync(join(root, 'scripts'))
      for (const script of ['package-gate.mjs', 'stage-package.mjs', 'release-identity.mjs'])
        cpSync(join(ROOT, 'scripts', script), join(root, 'scripts', script))
      for (const name of ['bin', 'LICENSE', 'NOTICE', 'package.json', 'release-identity.json'])
        cpSync(join(ROOT, name), join(root, name), { recursive: true })
      cpSync(SHIPPED_README, join(root, 'README.md'))
      // the command stages only what git tracks
      await track(root)
      const target = join(root, 'out')
      const ran = await nodeProcesses.run(
        process.execPath,
        [join(root, 'scripts', 'stage-package.mjs'), '--out', target, '--dist', dist],
        { cwd: root, env: { PATH: process.env.PATH, LEAK_SCAN_EXTRA: '' }, timeoutMs: 90_000 },
      )
      assert.deepEqual(ran.exit, { code: 0, signal: null }, ran.stderr)
      assert.match(
        readFileSync(join(target, '.prowlet-stage'), 'utf8'),
        /private-needles=not-checked\n$/,
      )
      assert.match(ran.stdout, /private needles NOT checked/)
      assert.match(ran.stderr, /private needles were not checked/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects an unknown flag with a usage line in both commands', async () => {
    const run = (script: string, args: string[]) =>
      nodeProcesses.run(process.execPath, [join(ROOT, 'scripts', script), ...args], {
        cwd: ROOT,
        env: { PATH: process.env.PATH, LEAK_SCAN_EXTRA: NEEDLE },
        timeoutMs: 30_000,
      })
    const gateRun = await run('package-gate.mjs', ['--require-needle', out])
    assert.deepEqual(gateRun.exit, { code: 2, signal: null })
    assert.match(gateRun.stderr, /^usage: node scripts\/package-gate\.mjs/)
    const stageRun = await run('stage-package.mjs', [
      '--require-needle',
      '--out',
      join(scratch, 'typo'),
    ])
    assert.deepEqual(stageRun.exit, { code: 2, signal: null })
    assert.match(stageRun.stderr, /^stage: unknown argument; usage: /)
    assert.equal(existsSync(join(scratch, 'typo')), false)
  })

  it('prints no needle when npm pack fails on a malformed package.json', () => {
    const copy = join(scratch, 'malformed')
    cpSync(out, copy, { recursive: true })
    writeFileSync(join(copy, 'package.json'), `{ "version": "1", "name": "${NEEDLE}`)
    assert.throws(
      () => gate.packedFiles(copy),
      (e: Error) => e.message.includes(NEEDLE),
      'control',
    )
    const problems = gate.checkFolder(copy, { ...process.env, LEAK_SCAN_EXTRA: NEEDLE })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /^pack: npm pack failed; last output: /)
    assert.equal((problems[0] ?? '').toLowerCase().includes(NEEDLE), false)
  })

  it('refuses an option with no value with a usage line, not a stack trace', async () => {
    const ran = await nodeProcesses.run(
      process.execPath,
      [join(ROOT, 'scripts', 'stage-package.mjs'), '--out'],
      { cwd: ROOT, env: { PATH: process.env.PATH }, timeoutMs: 20_000 },
    )
    assert.deepEqual(ran.exit, { code: 2, signal: null })
    assert.match(ran.stderr, /^stage: --out needs a folder; usage:/)
    assert.equal(ran.stderr.includes('    at '), false)
  })

  it('will not replace a folder that is not a staging folder', () => {
    const other = join(scratch, 'precious')
    mkdirSync(other)
    writeFileSync(join(other, 'keep.txt'), 'mine')
    assert.throws(() => stager.stage({ out: other, dist }), /not a staging folder/)
    assert.equal(existsSync(join(other, 'keep.txt')), true)
  })
})

describe('the package manifest in the repository', () => {
  it('packs the bin scripts and not the bin README, from the repository root as well', async () => {
    const gate = await load<Gate>('package-gate.mjs')
    const packed = gate.packedFiles(ROOT)
    assert.ok(packed.includes('bin/prowlet.mjs') && packed.includes('bin/node-version.mjs'))
    assert.equal(existsSync(join(ROOT, 'bin', 'README.md')), true, 'control: the README exists')
    assert.equal(packed.includes('bin/README.md'), false)
    assert.ok(packed.includes('NOTICE'), 'the NOTICE ships')
    for (const doc of ['CHANGELOG.md', 'RELEASING.md']) {
      assert.equal(existsSync(join(ROOT, doc)), true, `control: ${doc} exists at the root`)
      assert.equal(packed.includes(doc), false, `${doc} stays out of the package`)
    }
  })

  it('is private at the root, so only the staged folder can be published', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      private?: boolean
      version: string
      license: string
      publishConfig: { tag: string }
      scripts: Record<string, string>
      bin: Record<string, string>
      files: string[]
      author: string
    }
    assert.equal(manifest.private, true, 'a root publish must be refused by npm itself')
    assert.match(manifest.version, /^0\.1\.0-beta\.\d+$/)
    assert.equal(manifest.license, 'Apache-2.0')
    assert.equal(manifest.publishConfig.tag, 'beta')
    assert.match(manifest.scripts.prepublishOnly ?? '', /^pnpm check && /)
    assert.match(manifest.scripts.stage ?? '', /stage-package\.mjs --require-needles$/)
    assert.deepEqual(manifest.bin, { prowlet: 'bin/prowlet.mjs' })
    assert.deepEqual(manifest.files, ['bin/*.mjs', 'dist', 'NOTICE'])
    assert.equal(manifest.author, OWNER)
  })

  it('lists the platforms it supports, so npm refuses an install anywhere else', () => {
    assert.deepEqual(ROOT_MANIFEST.os, ['darwin', 'linux'])
  })
})

describe('what the gate expects of the package comes from the committed identity file', () => {
  let gate: Gate
  before(async () => {
    gate = await load<Gate>('package-gate.mjs')
  })

  it("expects what the identity file says, and this repository's package.json says the same", () => {
    const identity = gate.loadIdentity()
    assert.equal(identity.repo, ANCHOR.repository)
    assert.equal(identity.author, ANCHOR.author)
    assert.deepEqual(identity.fields, { repository: REPOSITORY, homepage: HOMEPAGE, bugs: BUGS })
    assert.deepEqual(ROOT_MANIFEST.repository, REPOSITORY, 'package.json repository')
    assert.equal(ROOT_MANIFEST.homepage, HOMEPAGE, 'package.json homepage')
    assert.deepEqual(ROOT_MANIFEST.bugs, BUGS, 'package.json bugs')
    assert.equal(ROOT_MANIFEST.author, OWNER, 'package.json author')
    assert.ok(LICENSE.includes(`Copyright 2026 ${OWNER}`), 'the LICENSE copyright line')
    assert.deepEqual(gate.checkPackage(pkg({ manifest: { author: OWNER } })), [])
  })

  it('fails a package.json edited to another repository or author, in a whole staged folder', () => {
    const base = mkdtempSync(join(tmpdir(), 'prowlet-identity-'))
    try {
      const stagedOut = join(base, 'out')
      const stage = (manifestOver: Record<string, unknown>): string[] => {
        rmSync(stagedOut, { recursive: true, force: true })
        mkdirSync(join(stagedOut, 'bin'), { recursive: true })
        mkdirSync(join(stagedOut, 'dist'), { recursive: true })
        writeFileSync(join(stagedOut, 'README.md'), GOOD_README)
        writeFileSync(join(stagedOut, 'LICENSE'), LICENSE)
        writeFileSync(join(stagedOut, 'bin', 'prowlet.mjs'), '#!/usr/bin/env node\n')
        writeFileSync(join(stagedOut, 'dist', 'index.js'), 'export const x = 1\n')
        writeFileSync(
          join(stagedOut, 'package.json'),
          manifestText({ author: OWNER, files: ['bin', 'dist'], ...manifestOver }),
        )
        return gate.checkFolder(stagedOut, ISOLATED)
      }
      assert.deepEqual(stage({}), [], 'control: the right values pass')
      const other = { type: 'git', url: 'git+https://github.com/someone/else.git' }
      assert.ok(stage({ repository: other }).some((p) => p.includes('repository must be exactly')))
      assert.ok(stage({ author: 'Someone Else' }).some((p) => p.includes('author must be exactly')))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('prints exactly the repository line the release workflow reads, and nothing on a bad identity file', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'prowlet-identity-cli-')))
    try {
      mkdirSync(join(base, 'scripts'))
      cpSync(
        join(ROOT, 'scripts', 'release-identity.mjs'),
        join(base, 'scripts', 'release-identity.mjs'),
      )
      const run = (): ReturnType<typeof nodeProcesses.run> =>
        nodeProcesses.run(process.execPath, [join(base, 'scripts', 'release-identity.mjs')], {
          cwd: base,
          env: { PATH: process.env.PATH },
          timeoutMs: 30_000,
        })
      writeFileSync(join(base, 'release-identity.json'), JSON.stringify(ANCHOR))
      const good = await run()
      assert.deepEqual(good.exit, { code: 0, signal: null })
      assert.equal(good.stdout, `repository=${ANCHOR.repository}\n`)
      writeFileSync(join(base, 'release-identity.json'), JSON.stringify({ ...ANCHOR, handle: 'x' }))
      const bad = await run()
      assert.deepEqual(bad.exit, { code: 1, signal: null })
      assert.equal(bad.stdout, '')
      assert.match(
        bad.stderr,
        /^release-identity: release-identity\.json handle is not the owner part/,
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('does not take the identity from a package.json, even one beside the identity file', () => {
    const base = mkdtempSync(join(tmpdir(), 'prowlet-identity-pj-'))
    try {
      const other = {
        repository: 'someone/else',
        handle: 'someone',
        author: 'Some One',
        ownerName: 'Some',
      }
      const otherUrl = 'git+https://github.com/someone/else.git'
      const folder = join(base, 'pack')
      mkdirSync(folder)
      writeFileSync(
        join(folder, 'package.json'),
        manifestText({
          author: other.author,
          repository: { type: 'git', url: otherUrl },
          homepage: 'https://github.com/someone/else#readme',
          bugs: { url: 'https://github.com/someone/else/issues' },
        }),
      )
      const root = join(base, 'root')
      mkdirSync(root)
      writeFileSync(join(root, 'release-identity.json'), JSON.stringify(ANCHOR))
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ author: other.author, repository: { type: 'git', url: otherUrl } }),
      )
      const problems = gate.checkFolder(folder, ISOLATED, { identityRoot: root })
      assert.ok(
        problems.some((p) => p.includes('repository must be exactly')),
        problems.join('\n'),
      )
      assert.ok(problems.some((p) => p.includes('author must be exactly')))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('judges a folder against the identity file under the given root, and fails closed without one', () => {
    const base = mkdtempSync(join(tmpdir(), 'prowlet-identity-root-'))
    try {
      const folder = join(base, 'pack')
      mkdirSync(folder)
      writeFileSync(join(folder, 'package.json'), manifestText({ author: OWNER }))
      const empty = join(base, 'empty')
      mkdirSync(empty)
      assert.deepEqual(gate.checkFolder(folder, ISOLATED, { identityRoot: empty }), [
        'manifest: release-identity.json cannot be read',
      ])
      writeFileSync(join(empty, 'release-identity.json'), '{ nope')
      assert.deepEqual(gate.checkFolder(folder, ISOLATED, { identityRoot: empty }), [
        'manifest: release-identity.json is not valid JSON',
      ])
      writeFileSync(
        join(empty, 'release-identity.json'),
        JSON.stringify({ ...ANCHOR, handle: 'x' }),
      )
      assert.match(
        gate.checkFolder(folder, ISOLATED, { identityRoot: empty })[0] ?? '',
        /^manifest: release-identity.json handle is not the owner part/,
      )
      writeFileSync(join(empty, 'release-identity.json'), JSON.stringify(ANCHOR))
      assert.ok(
        gate
          .checkFolder(folder, ISOLATED, { identityRoot: empty })
          .every((p) => !p.includes('release-identity')),
        'a valid identity file under the root is read',
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('gates a fork by its own identity, and still fails a package that carries another one', () => {
    const fork = gate.identityOf({
      repository: 'forkowner/prowlet-fork',
      handle: 'forkowner',
      author: 'Alice Smith',
      ownerName: 'Alice',
    })
    const mine = {
      repository: { type: 'git', url: 'git+https://github.com/forkowner/prowlet-fork.git' },
      homepage: 'https://github.com/forkowner/prowlet-fork#readme',
      bugs: { url: 'https://github.com/forkowner/prowlet-fork/issues' },
      author: 'Alice Smith',
    }
    const licence = LICENSE.replace(`Copyright 2026 ${OWNER}`, 'Copyright 2026 Alice Smith')
    assert.deepEqual(
      gate.checkPackage({
        ...pkg({ files: { LICENSE: licence }, manifest: mine }),
        identity: fork,
      }),
      [],
    )
    const foreign = pkg({
      files: { LICENSE: licence },
      manifest: { ...mine, repository: REPOSITORY },
    })
    assert.ok(
      gate
        .checkPackage({ ...foreign, identity: fork })
        .some((p) => p.startsWith('manifest:') && p.includes('repository must be exactly')),
    )
    const named = pkg({ files: { LICENSE: licence }, manifest: { ...mine, author: OWNER } })
    assert.ok(
      gate
        .checkPackage({ ...named, identity: fork })
        .some((p) => p.includes('author must be exactly "Alice Smith"')),
    )
  })

  it('rejects an identity file that is not exactly the four agreeing fields', () => {
    const good = { repository: 'a/b', handle: 'a', author: 'Al Bo', ownerName: 'Al' }
    assert.doesNotThrow(() => gate.identityOf(good))
    for (const bad of [
      null,
      [],
      {},
      { ...good, extra: 'x' },
      { ...good, repository: 'a/b/c' },
      { ...good, repository: 'git+https://github.com/a/b.git' },
      { ...good, handle: 'b' },
      { ...good, author: ' Al Bo' },
      { ...good, ownerName: 'Zed' },
      { ...good, ownerName: 'Bo' },
      { ...good, ownerName: 'Al Bo' },
      { ...good, ownerName: 'al' },
      { ...good, ownerName: '' },
      { repository: 'a/b', handle: 'a', author: 'Al Bo' },
    ]) {
      assert.throws(() => gate.identityOf(bad), JSON.stringify(bad))
    }
  })
})

describe('the tarball gate: nothing local, no secret and nothing that runs on install', () => {
  let gate: Gate
  before(async () => {
    gate = await load<Gate>('package-gate.mjs')
  })

  it('refuses scripts and every kind of dependency in the staged manifest', () => {
    for (const field of [
      'scripts',
      'dependencies',
      'optionalDependencies',
      'peerDependencies',
      'bundleDependencies',
      'bundledDependencies',
    ]) {
      const problems = gate.checkPackage(pkg({ manifest: { [field]: { a: '1' } } }))
      assert.ok(
        problems.some((p) => p.startsWith('manifest:') && p.includes(field)),
        field,
      )
    }
  })

  it('refuses a home path, a temporary folder or a token in any packed file, with no needle configured', () => {
    // each is built here, so this file holds none of them
    for (const planted of [
      ['', 'Users', 'riley', 'work'].join('/'),
      ['', 'home', 'riley', 'work'].join('/'),
      ['', 'private', 'var', 'folders', 'j_', 'abc123def456', 'T'].join('/'),
      `ghp_${'Ab1'.repeat(12)}`,
      `npm_${'Ab1'.repeat(12)}`,
      `ASIA${'AB12'.repeat(4)}`,
      `AROA${'AB12'.repeat(4)}`,
      ['xoxe', 'Ab1'.repeat(6)].join('-'),
      `aws_secret_access_key = "${'Ab1/'.repeat(10)}"`,
      ['sk', 'proj', 'Ab1'.repeat(12)].join('-'),
      ['xapp', '1', 'Ab1'.repeat(6)].join('-'),
      `${'-'.repeat(5)}BEGIN RSA PRIVATE KEY${'-'.repeat(5)}`,
      ['', 'Users', 'riley'].join('\\/'),
      ['', 'USERS', 'riley'].join('/'),
      ['', 'Users', 'riley', 'work'].join('-'),
      ['', 'private', 'tmp', 'claude-501', 'x'].join('/'),
      ['', 'Volumes', 'Acme', 'x'].join('/'),
      ['Rileys', 'MacBook', 'Pro'].join('-'),
    ]) {
      const problems = gate.checkPackage(pkg({ files: { 'dist/index.js': `// ${planted}\n` } }))
      assert.ok(
        problems.some((p) => p.startsWith('local:')),
        planted,
      )
      assert.ok(!problems.join('\n').includes(planted), 'the report repeats it')
    }
  })

  it('lets the placeholders in comments pass', () => {
    const text = ['...', '<name>', 'name', 'x', 'you']
      .map((n) => ['', 'Users', n].join('/'))
      .join(' ')
    assert.deepEqual(
      gate.checkPackage(
        pkg({ files: { 'dist/index.js': `// ${text} /home/<name> /var/folders/..\n` } }),
      ),
      [],
    )
  })
})
