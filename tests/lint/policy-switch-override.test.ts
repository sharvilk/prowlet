// `decideWithSwitch` takes the approval switch as an argument so tests can see the approve row. If any
// other source file called it, that file could approve while the real switch is off. Only the policy
// file may mention it; everything else calls `decidePublication`.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')
const ALLOWED = join(SRC, 'core', 'publication-policy.ts')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  )
}

describe('the approval switch override stays in the policy file', () => {
  it('no other file under src calls decideWithSwitch', () => {
    const hits = files(SRC).filter(
      (f) =>
        f !== ALLOWED &&
        /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f) &&
        readFileSync(f, 'utf8').includes('decideWithSwitch'),
    )
    assert.deepEqual(hits, [])
  })

  it('the policy file itself does define it (the scan is looking at the right place)', () => {
    assert.ok(readFileSync(ALLOWED, 'utf8').includes('decideWithSwitch('))
  })
})
