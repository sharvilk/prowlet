// The Node version guard at the start of the `prowlet` bin: the pure check in bin/node-version.mjs,
// the bin calling it before dist/ is imported, and the places that name the minimum agreeing, the Node
// typings included.

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { NODE_MINIMUM, nodeIsNewEnough } from '../../src/core/nodeVersion.js'
import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const GUARD = join(ROOT, 'bin', 'node-version.mjs')

type Guard = {
  NODE_MINIMUM: string
  nodeIsNewEnough(found: string, needed?: string): boolean
  nodeVersionProblem(found: string, needed?: string): string | undefined
  requireNode(found: string, exit?: (code: number) => void, print?: (line: string) => void): void
}
const load = async (): Promise<Guard> => (await import(pathToFileURL(GUARD).href)) as Guard

const CASES: [string, boolean][] = [
  ['20.11.0', false],
  ['22.14.9', false],
  ['22.15.0', true],
  ['22.15.1', true],
  ['22.20.5', true],
  ['23.0.0', true],
  ['24.1.0', true],
  ['9.99.99', false],
  ['100.0.0', true],
  ['nonsense', false],
]

describe('the Node version check', () => {
  it('accepts 22.15.0 and newer and refuses anything older', async () => {
    const guard = await load()
    for (const [version, expected] of CASES) {
      assert.equal(guard.nodeIsNewEnough(version), expected, version)
      assert.equal(nodeIsNewEnough(version), expected, `core: ${version}`)
    }
  })

  it('says one plain line naming the version found and the version needed', async () => {
    const guard = await load()
    assert.equal(
      guard.nodeVersionProblem('20.11.0'),
      'prowlet needs Node 22.15.0 or newer; this is Node 20.11.0.',
    )
    assert.equal(guard.nodeVersionProblem('24.1.0'), undefined)
  })

  it('the bin, the core and package.json name the same minimum', async () => {
    const guard = await load()
    assert.equal(guard.NODE_MINIMUM, NODE_MINIMUM)
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      engines: { node: string }
    }
    assert.equal(manifest.engines.node, `>=${NODE_MINIMUM.replace(/\.0$/, '')}`)
  })

  it('the Node typings are the minimum Node major, and Dependabot never proposes a newer major', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>
    }
    const typings = manifest.devDependencies['@types/node']
    assert.ok(typings, '@types/node is a dev dependency')
    assert.equal(typings.replace(/^[~^]/, '').split('.')[0], NODE_MINIMUM.split('.')[0])
    const dependabot = readFileSync(join(ROOT, '.github', 'dependabot.yml'), 'utf8')
    assert.match(
      dependabot,
      /- dependency-name: '@types\/node'\n\s+update-types:\n\s+- version-update:semver-major/,
    )
  })

  it('requireNode prints the line and exits 2 for an old Node, and does nothing for a new one', async () => {
    const guard = await load()
    const ranWith = (version: string): string[] => {
      const calls: string[] = []
      guard.requireNode(
        version,
        (code) => void calls.push(`exit ${code}`),
        (line) => void calls.push(line),
      )
      return calls
    }
    assert.deepEqual(ranWith('24.1.0'), [])
    assert.deepEqual(ranWith('20.11.0'), [
      'prowlet needs Node 22.15.0 or newer; this is Node 20.11.0.',
      'exit 2',
    ])
  })
})

describe('the bin', () => {
  it('the guard module run on its own exits 2 with the line for an old Node', async () => {
    const script = `import(${JSON.stringify(pathToFileURL(GUARD).href)}).then((m) => m.requireNode('20.11.0'))`
    const ran = await nodeProcesses.run(process.execPath, ['-e', script], {
      cwd: ROOT,
      env: { PATH: process.env.PATH },
      timeoutMs: 20_000,
    })
    assert.deepEqual(ran.exit, { code: 2, signal: null })
    assert.equal(ran.stdout, '')
    assert.equal(ran.stderr, 'prowlet needs Node 22.15.0 or newer; this is Node 20.11.0.\n')
  })

  it('the real bin, on a faked old Node, exits 2 without loading dist; on a good one it loads dist', async () => {
    const copy = mkdtempSync(join(tmpdir(), 'prowlet-bin-test-'))
    try {
      mkdirSync(join(copy, 'bin'))
      mkdirSync(join(copy, 'dist'))
      for (const name of ['prowlet.mjs', 'node-version.mjs']) {
        cpSync(join(ROOT, 'bin', name), join(copy, 'bin', name))
      }
      writeFileSync(join(copy, 'package.json'), '{"type":"module"}')
      writeFileSync(
        join(copy, 'dist', 'index.js'),
        "process.stdout.write('DIST LOADED\\n')\nexport const run = () => Promise.resolve(0)\n",
      )
      const fake = (version: string): string =>
        `data:text/javascript,Object.defineProperty(process.versions,'node',{value:'${version}'})`
      const runWith = (version: string) =>
        nodeProcesses.run(
          process.execPath,
          ['--import', fake(version), join(copy, 'bin', 'prowlet.mjs')],
          { cwd: copy, env: { PATH: process.env.PATH }, timeoutMs: 20_000 },
        )
      for (const version of ['20.11.0', '22.14.9']) {
        const ran = await runWith(version)
        assert.deepEqual(ran.exit, { code: 2, signal: null }, version)
        assert.equal(ran.stdout, '', `${version} loaded dist`)
        assert.equal(ran.stderr, `prowlet needs Node 22.15.0 or newer; this is Node ${version}.\n`)
      }
      const good = await runWith('22.15.0')
      assert.deepEqual(good.exit, { code: 0, signal: null })
      assert.equal(good.stdout, 'DIST LOADED\n')
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  })

  it('checks the version before it imports dist, and imports dist only dynamically', () => {
    const bin = readFileSync(join(ROOT, 'bin', 'prowlet.mjs'), 'utf8')
    const check = bin.indexOf('requireNode(process.versions.node)')
    const load = bin.indexOf("import('../dist/index.js')")
    assert.ok(check > 0 && load > check, 'the check comes first')
    assert.equal(/^import .*dist/m.test(bin), false, 'no static import of dist')
  })

  it('the guard file imports nothing, so it runs on any Node', () => {
    assert.equal(/^\s*import\b|\brequire\(|\bimport\(/m.test(readFileSync(GUARD, 'utf8')), false)
  })
})
