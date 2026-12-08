// The real full-screen terminal port: it opens and closes cleanly, does not touch raw mode without a terminal, and
// a process that dies by an uncaught exception still puts the terminal back.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { LEAVE_SCREEN } from '../../src/core/tui-sequences.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { nodeScreen } from '../../src/ports/screen.js'

const SCREEN_MODULE = pathToFileURL(
  fileURLToPath(new URL('../../src/ports/screen.js', import.meta.url)),
).href

describe('nodeScreen', () => {
  it('gives a size even when the output is not a terminal', () => {
    const { columns, rows } = nodeScreen().size()
    assert.ok(columns > 0 && rows > 0)
  })

  it('opens and closes, removing every listener it added, and closing twice is harmless', () => {
    const before = [
      process.stdin.listenerCount('data'),
      process.stdout.listenerCount('resize'),
      process.listenerCount('exit'),
    ]
    const close = nodeScreen().open({ onInput: () => undefined, onResize: () => undefined })
    assert.equal(process.stdin.listenerCount('data'), before[0]! + 1)
    assert.equal(process.stdout.listenerCount('resize'), before[1]! + 1)
    assert.equal(process.listenerCount('exit'), before[2]! + 1)
    close()
    close()
    assert.deepEqual(
      [
        process.stdin.listenerCount('data'),
        process.stdout.listenerCount('resize'),
        process.listenerCount('exit'),
      ],
      before,
    )
  })

  it('puts the terminal back when the process dies of an uncaught exception', async () => {
    const script = [
      `import { nodeScreen } from ${JSON.stringify(SCREEN_MODULE)}`,
      'nodeScreen().open({ onInput: () => undefined, onResize: () => undefined })',
      "throw new Error('boom')",
    ].join('\n')
    const ran = await nodeProcesses.run(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH },
      timeoutMs: 20_000,
      stdin: '',
    })
    assert.equal(ran.exit.code, 1)
    assert.ok(ran.stdout.endsWith(LEAVE_SCREEN), 'the restore sequence was the last thing written')
  })
})
