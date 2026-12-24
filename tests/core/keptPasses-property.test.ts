// A review that takes kept passes decides what a review that runs every pass decides, when both are given the same
// answers. Random big reviews: how many parts, what each pass finds and opens, and where the first try stopped.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import type { PanelReviewResult } from '../../src/core/panel.js'
import { RECORDED_PRINT_LIMIT } from '../fixtures/usageLimit.js'
import { keptStore, turn } from '../keptRig.js'
import type { Turn } from '../keptRig.js'
import { WIDE, passOf } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'

const RUNS = 60
const SEVERITIES = ['blocker', 'major', 'minor', 'nit']
const BODIES = [
  'it breaks when the list is empty',
  'see https://example.com/x for why',
  'the path /Users/someone/notes.txt is read',
  'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is written to the log',
  'ask @someone about it\n\n\n\nsecond paragraph with `code` and <b>tags</b>',
]
const EVIDENCE = ['x3', 'a < b && c > d', 'key = "AKIAABCDEFGHIJKLMNOP"', '  indented\n  lines']

/** The same numbers for the same words. */
function dice(seed: string): (sides: number) => number {
  let bytes = createHash('sha256').update(seed).digest()
  let at = 0
  return (sides) => {
    if (at === bytes.length) {
      bytes = createHash('sha256').update(bytes).digest()
      at = 0
    }
    return (bytes[at++] ?? 0) % sides
  }
}

/** What a pass answers, from the run's seed and the text it was sent. */
function answer(seed: number, files: readonly Sized[], pass: string, prompt: string): Answer {
  if (['diagnosis', 'cross', 'verifier'].includes(pass)) return {}
  const roll = dice(`${seed} ${prompt}`)
  const own = files.map(([path]) => path).filter((path) => prompt.includes(`+++ b/${path}`))
  const among = own.length > 0 ? own : files.map(([path]) => path)
  const findings = Array.from({ length: roll(3) }, (_, i) => {
    const line = roll(3) === 0 ? undefined : 1 + roll(200)
    return {
      id: `f${i + 1}`,
      severity: SEVERITIES[roll(SEVERITIES.length)],
      category: 'correctness',
      path: among[roll(among.length)],
      ...(line === undefined
        ? {}
        : { line, ...(roll(2) === 0 ? { endLine: line + roll(5) } : {}) }),
      title: `problem ${roll(100)}`,
      body: BODIES[roll(BODIES.length)],
      ...(roll(2) === 0 ? { evidence: EVIDENCE[roll(EVIDENCE.length)] } : {}),
      ...(roll(4) === 0 ? { suggestion: 'return x' } : {}),
      ...(roll(4) === 0 ? { diagram: 'a --> b\n  --> c' } : {}),
      ...(roll(4) === 0 ? { claim: true } : {}),
    }
  })
  const reads = among.filter(() => roll(4) !== 0)
  return { text: JSON.stringify({ findings }), reads }
}

/** Everything a review decides from, without what it paid. */
function decided(result: PanelReviewResult): unknown {
  assert.ok(result.ok, JSON.stringify(result))
  const { passRecords, lenses, big, ...rest } = result.panel
  return {
    ...rest,
    costUsd: 0,
    big: { ...big, reused: 0 },
    lenses: lenses.map((l) => (l.ran ? { ...l, costUsd: 0 } : l)),
    passRecords: passRecords.map((r) => ({ pass: r.pass, readCalls: r.readCalls })),
  }
}

describe('a review with kept passes and one without, given the same answers', () => {
  it(`decide the same (${RUNS} random reviews)`, async () => {
    let taken = 0
    let findings = 0
    let cleaned = 0
    for (let seed = 0; seed < RUNS; seed++) {
      const roll = dice(`shape ${seed}`)
      const files: Sized[] = Array.from({ length: 2 + roll(3) }, (_, i): Sized => [
        `p${'abcde'[i]}/f.ts`,
        1600,
        WIDE,
      ])
      const reply: Turn['reply'] = (pass, prompt) => answer(seed, files, pass, prompt)
      const stopAfter = 2 + roll(files.length * 4)
      let asked = 0
      const kept = await keptStore()
      try {
        const fresh = await turn(kept, { files, reply, settings: null })
        await turn(kept, {
          files,
          reply: (pass, prompt) =>
            asked++ === stopAfter && passOf(prompt) !== 'diagnosis'
              ? { over: RECORDED_PRINT_LIMIT }
              : reply(pass, prompt),
        })
        const resumed = await turn(kept, { files, reply })
        assert.deepEqual(decided(resumed.result), decided(fresh.result), `seed ${seed}`)
        assert.ok(resumed.result.ok)
        taken += resumed.result.panel.big?.reused ?? 0
        findings += resumed.result.panel.blocking.length
        cleaned += resumed.result.panel.signals.linksRemoved + resumed.result.panel.signals.secrets
      } finally {
        await kept.close()
      }
    }
    // the reviews the property was tried on had something to decide
    assert.ok(taken > RUNS && findings > RUNS && cleaned > RUNS, `${taken} ${findings} ${cleaned}`)
  })
})
