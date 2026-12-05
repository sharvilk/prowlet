import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ESLint } from 'eslint'

// Runs the project's own ESLint config over small sources placed as if they lived in src/core.
const eslint = new ESLint({ cwd: process.cwd() })

async function errorsIn(code: string, file = 'src/core/fixture.ts'): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: file })
  return (result?.messages ?? []).filter((m) => m.severity === 2).map((m) => m.message)
}

const forbidden: Record<string, string> = {}
for (const name of [
  'process',
  'module',
  'vm',
  'dns',
  'tls',
  'dgram',
  'stream',
  'zlib',
  'perf_hooks',
  'http2',
  'fs',
  'child_process',
  'net',
  'http',
  'https',
  'os',
  'worker_threads',
  'timers',
  'tty',
  'cluster',
  'v8',
  'inspector',
  'async_hooks',
  'repl',
  'wasi',
  'diagnostics_channel',
  'trace_events',
]) {
  forbidden[`import of ${name}`] = `import * as m from '${name}'\nexport const x = m\n`
  forbidden[`import of node:${name}`] = `import * as m from 'node:${name}'\nexport const x = m\n`
}
Object.assign(forbidden, {
  'dns/promises subpath': "import * as m from 'dns/promises'\nexport const x = m\n",
  'dynamic import': "export const x = import('./other.js')\n",
  'require call': "declare const require: (n: string) => unknown\nexport const x = require('fs')\n",
  'process global': 'export const x = process.argv\n',
  setImmediate: 'export const x = setImmediate(() => {})\n',
  queueMicrotask: 'queueMicrotask(() => {})\n',
  setTimeout: 'export const x = setTimeout(() => {}, 1)\n',
  'Math.random': 'export const x = Math.random()\n',
  "Math['random']": "export const x = Math['random']()\n",
  'a ./../ path out of src/core': "import * as m from './../index.js'\nexport const x = m\n",
  'a ../core/../ path out of src/core':
    "import * as m from '../core/../index.js'\nexport const x = m\n",
  'AbortSignal.timeout': 'export const s = AbortSignal.timeout(5)\n',
  'destructured random': 'const { random } = Math\nexport const x = random()\n',
  'destructured random with rename': 'const { random: r } = Math\nexport const x = r()\n',
  'Date.now': 'export const x = Date.now()\n',
  'aliased Date.now': 'export const x = Date.now\n',
  "Date['now']": "export const x = Date['now']()\n",
  'destructured now': 'const { now } = Date\nexport const x = now()\n',
  'new Date()': 'export const x = new Date()\n',
  globalThis: 'export const x = globalThis.process\n',
  console: "console.log('x')\nexport {}\n",
  'global.process': 'export const x = global.process\n',
  'Date() without new': 'export const x = Date()\n',
  'package import': "import { z } from 'zod'\nexport const x = z\n",
  'import leaving src/core': "import { x } from '../index.js'\nexport const y = x\n",
  'import from ports':
    "import { nodeProcesses } from '../ports/process.js'\nexport const x = nodeProcesses\n",
})

describe('pure core fence', () => {
  for (const [name, code] of Object.entries(forbidden)) {
    it(`rejects ${name} in src/core`, async () => {
      assert.ok((await errorsIn(code)).length > 0, `no error for: ${code}`)
    })
  }

  it('accepts pure code, including new Date(ms)', async () => {
    const code = [
      "import type { Clock } from './ports.js'",
      'export function at(clock: Clock): Date {',
      '  return new Date(clock.now())',
      '}',
      'export const mathOk = Math.floor(2.5) + Math.max(1, 2)',
      '',
    ].join('\n')
    assert.deepEqual(await errorsIn(code), [])
  })

  it('rejects a dynamic child_process import outside the process port', async () => {
    for (const name of ['node:child_process', 'child_process']) {
      const code = `export const x = import('${name}')\n`
      assert.ok((await errorsIn(code, 'src/other.ts')).length > 0, name)
      assert.deepEqual(await errorsIn(code, 'src/ports/process.ts'), [])
    }
  })

  it('does not apply the fence outside src/core', async () => {
    assert.deepEqual(await errorsIn('export const x = Math.random()\n', 'src/ports/fixture.ts'), [])
  })
})
