// What a script reads does not change: each command's output, its order and its exit code, against the stored copy in
// `tests/fixtures/plain-output/`. `PROWLET_WRITE_PLAIN_OUTPUT=1` writes the copies again, for a deliberate change.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { SCENARIOS } from '../plainScenarios.js'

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
