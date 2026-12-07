// `decideWithSwitch` takes the approval switch as an argument so tests can see the approve row. If any
// other source file called it, that file could approve while the real switch is off. Only the policy file
// and the publish step (which passes through a test-only override and otherwise lets the real switch
// decide) may mention it. The override itself, `approvalSwitchOverride`, and the constant `APPROVAL_ENABLED`
// are named only in the files that decide or re-decide an approval: the policy, the publish step, the
// head-move pass (which re-decides a held approval) and the status command (which shows the switch).

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')
const POLICY = join('core', 'publication-policy.ts')
const STEP = join('core', 'publishStep.ts')
const PASS = join('core', 'headMovePass.ts')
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

describe('the approval switch override stays where an approval is decided', () => {
  it('only the policy file and the publish step name decideWithSwitch', () => {
    assert.deepEqual(naming('decideWithSwitch'), [POLICY, STEP].sort())
  })

  it('only the publish step and the head-move pass name the test-only override', () => {
    assert.deepEqual(naming('approvalSwitchOverride'), [PASS, STEP].sort())
  })

  it('only the files that decide, re-decide or show an approval name the real switch', () => {
    assert.deepEqual(
      naming('APPROVAL_ENABLED').filter((f) => f !== join('core', 'README.md')),
      [STATUS, PASS, POLICY, STEP].sort(),
    )
  })

  it('the policy file itself does define it (the scan is looking at the right place)', () => {
    assert.ok(readFileSync(join(SRC, POLICY), 'utf8').includes('decideWithSwitch('))
  })

  it('the production callers never set the override', () => {
    for (const file of ['command-turn.ts', 'command-start.ts', 'command-run.ts']) {
      assert.ok(!readFileSync(join(SRC, 'core', file), 'utf8').includes('approvalSwitchOverride'))
    }
  })
})
