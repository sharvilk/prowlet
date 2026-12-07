// The switch in code has one definition, `APPROVAL_ENABLED` in approvalSwitch.ts, and one way to read it,
// `codeSwitch(override?)`. `decideWithSwitch` takes the switch as an argument so tests can see the approve row; if
// any other source file called it, that file could approve while the real switch is off, so only the policy and the
// publish step name it. The test-only override a run can carry, `approvalSwitchOverride`, is named only where it is
// declared and handed on (the ports type, the two commands and the head-move pass), and never in the production wiring
// (`src/index.ts` and `src/ports/`), which is what builds a real run.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')
const SWITCH = join('core', 'approvalSwitch.ts')
const POLICY = join('core', 'publication-policy.ts')
const STEP = join('core', 'publishStep.ts')
const HOLDS = join('core', 'approvalHolds.ts')
const STATUS = join('core', 'command-approvals.ts')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  )
}

/** The source files under `src` (relative paths) that name `word`, comments included. */
function naming(word: string): string[] {
  return files(SRC)
    .filter((f) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(f))
    .filter((f) => readFileSync(f, 'utf8').includes(word))
    .map((f) => f.slice(SRC.length + 1))
    .sort()
}

describe('the switch in code and its override stay where an approval is decided', () => {
  it('only approvalSwitch.ts names APPROVAL_ENABLED', () => {
    assert.deepEqual(naming('APPROVAL_ENABLED'), [SWITCH])
  })

  it('only the files that decide, re-decide or show an approval read the switch', () => {
    assert.deepEqual(naming('codeSwitch('), [HOLDS, STATUS, POLICY, STEP, SWITCH].sort())
  })

  it('only the policy file and the publish step name decideWithSwitch', () => {
    assert.deepEqual(naming('decideWithSwitch'), [POLICY, STEP].sort())
  })

  it('the override is named only where it is declared and handed on', () => {
    assert.deepEqual(
      naming('approvalSwitchOverride'),
      [
        join('core', 'command-start.ts'),
        join('core', 'command-turn.ts'),
        join('core', 'headMovePass.ts'),
        join('core', 'ports.ts'),
      ].sort(),
    )
  })

  it('the production wiring never sets it', () => {
    const wiring = files(SRC)
      .map((f) => f.slice(SRC.length + 1))
      .filter((f) => f === 'index.ts' || f.startsWith('ports'))
    assert.ok(wiring.length > 5, 'control: the wiring was found')
    for (const file of wiring) {
      assert.ok(!readFileSync(join(SRC, file), 'utf8').includes('approvalSwitchOverride'), file)
    }
  })

  it('the policy file itself does define it (the scan is looking at the right place)', () => {
    assert.ok(readFileSync(join(SRC, POLICY), 'utf8').includes('decideWithSwitch('))
  })
})
