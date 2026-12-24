// A review that takes kept passes decides what a review that runs every pass decides, when both are given the same
// answers. Random big reviews over two commits: how many parts, what each pass finds, opens and searches, where the
// first try stopped, and what the second commit changed, added or touched elsewhere. Both are taken through the
// panel's verdict and the publish step's decision, with approval switched on.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import type { PanelReviewResult } from '../../src/core/panel.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { decideWithSwitch } from '../../src/core/publication-policy.js'
import type { Decision } from '../../src/core/publication-types.js'
import { openApproval } from '../approvalFixtures.js'
import { RECORDED_PRINT_LIMIT } from '../fixtures/usageLimit.js'
import { OTHER, keptStore, sha, turn } from '../keptRig.js'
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

/** What a pass answers, from the run's seed and the lines of the change it was shown: never from the rest. */
function answer(seed: number, files: readonly Sized[], pass: string, prompt: string): Answer {
  if (['diagnosis', 'cross', 'verifier'].includes(pass)) return {}
  const shown = prompt.match(/^\+.*$/gm)?.join('\n') ?? ''
  const roll = dice(`${seed} ${pass} ${shown}`)
  const own = files.map(([path]) => path).filter((path) => prompt.includes(`+++ b/${path}`))
  const among = own.length > 0 ? own : files.map(([path]) => path)
  // one review in three finds nothing and opens everything, so that some can be approved
  const clean = dice(`clean ${seed}`)(3) === 0
  const findings = Array.from({ length: clean ? 0 : roll(3) }, (_, i) => {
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
  const reads = among.filter(() => clean || roll(4) !== 0)
  const searches =
    roll(4) === 0
      ? [{ name: 'Grep' as const, input: { pattern: 'x', path: among[roll(among.length)] } }]
      : []
  return { text: JSON.stringify({ findings }), reads, searches }
}

/** Everything a review decides from, without what it paid. */
function facts(result: PanelReviewResult): unknown {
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

/** What the publish step would do with it. */
function decided(result: PanelReviewResult, files: readonly Sized[], head: string): Decision {
  assert.ok(result.ok, JSON.stringify(result))
  const made = panelVerdict(result.panel)
  assert.ok(made.ok)
  return decideWithSwitch(
    {
      verdict: made.verdict,
      currentHead: head,
      facts: {
        authorLogin: 'alice',
        viewerLogin: 'owner',
        authorAssociation: 'COLLABORATOR',
        fork: false,
        requestedOnlyViaTeam: false,
        teamsListable: true,
        repositoryId: '1001',
      },
      optIn: { approve: true, repositoryId: '1001' },
      labels: [],
      paused: false,
      files: files.map(([path]) => ({ path, oldPath: null, changedLines: ['+const a = 1'] })),
      preTrust: { hit: false, signals: [] },
      publish: 'post',
      approval: openApproval(head, {}),
    },
    true,
  )
}

describe('a review with kept passes and one without, given the same answers', () => {
  it(`decide the same, a commit apart (${RUNS} random reviews)`, async () => {
    let taken = 0
    let findings = 0
    let cleaned = 0
    const kinds = new Set<string>()
    for (let seed = 0; seed < RUNS; seed++) {
      const roll = dice(`shape ${seed}`)
      const before: Sized[] = Array.from({ length: 2 + roll(3) }, (_, i): Sized => [
        `p${'abcde'[i]}/f.ts`,
        1600,
        WIDE,
      ])
      // the second commit: maybe one file rewritten, a new folder, or only a file outside the change
      const edited = roll(2) === 0 ? roll(before.length) : -1
      const after: Sized[] = before.map(([path, lines], i): Sized => [
        path,
        lines,
        i === edited ? `${WIDE}y` : WIDE,
      ])
      if (roll(3) === 0) after.push(['pz/new.ts', 40])
      const changed = [
        ...after.filter((file, i) => i === edited || i >= before.length).map(([path]) => path),
        ...(roll(3) === 0 ? [OTHER] : []),
      ]
      const second: Turn = {
        files: after,
        commit: sha(2),
        messages: ['one', `two ${seed}`],
        changed,
        reply: (pass, prompt) => answer(seed, after, pass, prompt),
      }
      // past the last pass the first review finishes; before that it meets a usage limit
      const stopAfter = 2 + roll(before.length * 5)
      let asked = 0
      const kept = await keptStore()
      try {
        const fresh = await turn(kept, { ...second, settings: null })
        await turn(kept, {
          files: before,
          reply: (pass, prompt) =>
            asked++ === stopAfter && passOf(prompt) !== 'diagnosis'
              ? { over: RECORDED_PRINT_LIMIT }
              : answer(seed, before, pass, prompt),
        })
        const resumed = await turn(kept, second)
        assert.deepEqual(facts(resumed.result), facts(fresh.result), `seed ${seed}`)
        const decision = decided(resumed.result, after, sha(2))
        assert.deepEqual(decision, decided(fresh.result, after, sha(2)), `seed ${seed}`)
        kinds.add(decision.kind)
        assert.ok(resumed.result.ok)
        taken += resumed.result.panel.big?.reused ?? 0
        findings += resumed.result.panel.blocking.length
        cleaned += resumed.result.panel.signals.linksRemoved + resumed.result.panel.signals.secrets
      } finally {
        await kept.close()
      }
    }
    // the reviews the property was tried on had something to decide, and not all the same way
    assert.ok(taken > RUNS && findings > RUNS && cleaned > RUNS, `${taken} ${findings} ${cleaned}`)
    assert.ok(kinds.has('approve') && kinds.size > 1, [...kinds].join(' '))
  })
})
