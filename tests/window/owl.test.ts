import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { iconFor, type IconFacts } from '../../src/core/menubar-model.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Owl = {
  owlState: (inbox: unknown) => string
  OWL_STATES: Record<string, [string, string]>
  owl: (state: string, options?: { size?: string }) => { attrs: Record<string, unknown> }
}
const load = async (): Promise<Owl> =>
  (await import(pathToFileURL(join(FOLDER, 'owl.js')).href)) as Owl

const NOW = Date.parse('2026-05-04T12:00:00Z')

/** An inbox reply that holds exactly the facts the menu bar decides its icon from. */
function inboxFor(facts: IconFacts) {
  const { condition, needs, approved, reviewing, quiet } = facts
  return {
    generatedAt: new Date(NOW).toISOString(),
    needsYou: Array.from({ length: needs }, () => ({})),
    counts: { needsYou: needs },
    recent: approved ? [{ kind: 'approved', at: NOW - 1000, approvedAt: NOW - 1000 }] : [],
    health: {
      service: { running: true },
      adminSwitchedOff: false,
      breaker: condition === 'problem' ? { since: NOW } : null,
      paused: condition === 'paused' ? { by: 'you', since: NOW } : null,
      usageLimit: condition === 'waiting' ? { until: NOW } : null,
      lastFailure: condition === 'notice' ? { kind: 'network', sentence: '', at: NOW } : null,
      throttle: null,
      reserve: null,
      quietHours: quiet ? { until: NOW } : null,
      queue: { reviewing: reviewing ? 1 : 0 },
    },
  }
}

describe("the window's owl", () => {
  it('shows the same state as the menu bar for every combination of facts', async () => {
    const { owlState, OWL_STATES } = await load()
    for (const condition of ['problem', 'paused', 'waiting', 'notice', null] as const)
      for (const needs of [0, 2])
        for (const approved of [false, true])
          for (const reviewing of [false, true])
            for (const quiet of [false, true]) {
              const facts = { condition, needs, approved, reviewing, quiet }
              const state = owlState(inboxFor(facts))
              assert.equal(state, iconFor(facts), JSON.stringify(facts))
              assert.ok(OWL_STATES[state], state)
            }
  })

  it('has words for ten states, and is unknown before the first answer', async () => {
    const { owlState, OWL_STATES } = await load()
    assert.equal(Object.keys(OWL_STATES).length, 10)
    assert.equal(owlState(null), 'unknown')
  })

  it('draws the quiet owl, with its eyes, for a name that is no state', async () => {
    const { owl, OWL_STATES } = await load()
    const drawn = (name: string): string => String(owl(name, { size: 'empty' }).attrs['class'])
    for (const name of ['watching', 'constructor', 'toString', ''])
      assert.match(drawn(name), / s-idle$/, name)
    for (const name of [...Object.keys(OWL_STATES), 'unknown'])
      assert.ok(drawn(name).endsWith(` s-${name}`), name)
  })
})
