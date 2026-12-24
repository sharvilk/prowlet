// What a script reads does not change: each command's output, its order and its exit code, against the stored copy in
// `tests/fixtures/plain-output/`, also at a terminal that must not be drawn on. `PROWLET_WRITE_PLAIN_OUTPUT=1` writes the copies again, for a deliberate change.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { fakeLive } from '../liveScreen.js'
import { SCENARIOS } from '../plainScenarios.js'
import type { Variant } from '../plainScenarios.js'

const fileOf = (name: string): string =>
  fileURLToPath(new URL(`../../../tests/fixtures/plain-output/${name}.jsonl`, import.meta.url))

describe('the plain output of the commands that show progress', () => {
  for (const scenario of SCENARIOS) {
    it(scenario.name, async () => {
      const got = await scenario.run({})
      if (process.env['PROWLET_WRITE_PLAIN_OUTPUT'] === '1') {
        writeFileSync(fileOf(scenario.name), got)
        return
      }
      assert.equal(got, readFileSync(fileOf(scenario.name), 'utf8'))
    })
  }
})

describe('where nothing is drawn, the output is the same at a terminal', () => {
  const cases: [string, Variant, boolean][] = [
    ['NO_COLOR', { env: { NO_COLOR: '1' } }, true],
    ['TERM=dumb', { env: { TERM: 'dumb' } }, true],
    ['--plain', { args: ['--plain'] }, true],
    ['output that is not a terminal', {}, false],
  ]
  for (const [name, variant, tty] of cases) {
    for (const scenario of SCENARIOS) {
      it(`${name}: ${scenario.name}`, async () => {
        const live = fakeLive(100, 40, tty)
        const got = await scenario.run({ ...variant, ports: (ports) => ({ ...ports, live }) })
        assert.equal(got, readFileSync(fileOf(scenario.name), 'utf8'))
        assert.deepEqual(live.raw, [])
      })
    }
  }
})
