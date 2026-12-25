// A review that takes kept passes decides what a review that runs every pass decides, when both are given the same
// answers. Random big reviews over two commits: how many parts, what each pass finds, opens and searches, where the
// first try stopped, and what the second commit changed, added or touched elsewhere. Both are taken through the
// panel's verdict and the publish step's decision, with approval switched on.
//
// The second half spans more commits, and there the two reviews need not be equal: a kept plan groups files its own
// way. One thing must hold: kept passes never make a review approve what the same review without them would not.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import type { PanelOptions, PanelReviewResult } from '../../src/core/panel.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { decideWithSwitch } from '../../src/core/publication-policy.js'
import type { Decision } from '../../src/core/publication-types.js'
import { openApproval } from '../approvalFixtures.js'
import { RECORDED_PRINT_LIMIT } from '../fixtures/usageLimit.js'
import { OTHER, ROOMY, keptStore, label, sha, turn } from '../keptRig.js'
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

/**
 * A pull request over several commits. Each commit may change the file outside the change that the code calls,
 * rewrite a file, fill a recording with many more lines, and add recorded data, a test or code in a new folder.
 */
function history(seed: number, commits: number): { files: Sized[]; outside: number }[] {
  const roll = dice(`history ${seed}`)
  let files: Sized[] = [
    ['pa/f.ts', 1600, WIDE],
    ['pb/f.ts', 1600, WIDE],
    ['tests/fixtures/base.json', 40, 'v0 '],
    ['tests/base.test.ts', 40, 'v0 '],
  ]
  let outside = 0
  const list = [{ files, outside }]
  for (let c = 1; c < commits; c++) {
    if (roll(2) === 0) outside = c
    if (roll(4) === 0) {
      const edited = roll(files.length)
      files = files.map(([path, lines, text], i): Sized => [
        path,
        lines,
        i === edited ? `${text}y` : text!,
      ])
    }
    if (roll(3) === 0) {
      files = files.map(([path, lines, text]): Sized => [
        path,
        path.endsWith('.json') ? 4000 : lines,
        text!,
      ])
    }
    const added: Sized[] = []
    if (roll(2) === 0) added.push([`tests/fixtures/n${c}.json`, 40, `v${c} `])
    if (roll(3) === 0) added.push([`tests/n${c}.test.ts`, 40, `v${c} `])
    if (roll(6) === 0) added.push([`pn${c}/f.ts`, 30, `v${c} `])
    files = [...files, ...added]
    list.push({ files, outside })
  }
  return list
}

/**
 * What a pass answers about a commit. Everything is said of one file, whatever else its part holds, so that two
 * reviews which group the files differently still hear the same:
 * - a fault in the code's own lines, or in how it uses the outside file for a pass that opens that one;
 * - a caller the outside file's last change broke, which only a trace finds, by a search of the whole checkout;
 * - a check the code relies on that another part or the outside file no longer makes, which only the security pass
 *   reports, a minor, having searched the whole checkout;
 * - in a test or recorded data, a fault only the passes over code report, so only where a closer read was asked;
 * - the diagnosis asks for that closer read of the same tests at every commit, and of a recording by its size.
 */
function world(seed: number, at: { files: Sized[]; outside: number }) {
  const chance = (sides: number, ...words: unknown[]): boolean =>
    dice(`${seed} ${words.join(' ')}`)(sides) === 0
  const fault = (path: string, severity = 'blocker') => ({
    id: 'f1',
    severity,
    category: 'correctness',
    path,
    line: 1,
    title: `wrong in ${path.replace(/[^a-z0-9]/g, ' ')}`,
    body: 'it breaks',
  })
  return (pass: string, prompt: string): Answer => {
    const paths = at.files.map(([path]) => path)
    if (pass === 'diagnosis') {
      const groups = [0, 1].map((n) => ({
        name: `g${n}`,
        files: paths.filter((path) => dice(`group ${seed} ${path}`)(2) === n),
      }))
      const lines = (path: string): number =>
        Number(new RegExp(`"path":"${path}"[^}]*"lines":"\\+(\\d+)`).exec(prompt)?.[1])
      const closer = paths.filter((path) =>
        path.endsWith('.json')
          ? lines(path) > 1000
          : path.startsWith('tests/') && chance(3, 'closer', path),
      )
      return { text: JSON.stringify({ shape: 'parts', groups, closer }) }
    }
    if (pass === 'verifier') {
      const ids = [...new Set([...prompt.matchAll(/"id":\s*"(F\d+)"/g)].map((m) => m[1]))]
      const verdicts = ids.map((id) => ({
        id,
        verdict: 'confirmed',
        reason: 'read it',
        rests_on: 'code',
        must_fix: true,
        must_fix_kind: 'people',
        must_fix_why: 'x',
      }))
      return { text: JSON.stringify({ verdicts }) }
    }
    if (pass === 'cross') return {}
    const shown = at.files.filter(([path]) => prompt.includes(`+++ b/${path}`))
    const opensOutside = shown.some(([path]) => chance(4, 'calls', path))
    const findings = shown.flatMap(([path, , text]) => {
      if (path.startsWith('tests/')) {
        const sees = pass === 'correctness' || pass === 'security'
        return sees && chance(3, 'data', path, text) ? [fault(path)] : []
      }
      if (pass === 'trace' && chance(4, 'broken', path, at.outside)) return [fault(path)]
      const own = ['correctness', 'trace'].includes(pass) && chance(14, 'own', path, text)
      const uses = chance(4, 'calls', path) && chance(6, 'uses', path, text, at.outside)
      const others = at.files
        .filter(([other]) => other !== path && !other.startsWith('tests/'))
        .map(([, , text]) => text)
      const unchecked = pass === 'security' && chance(8, 'relies', path, ...others, at.outside)
      if (unchecked) return [{ ...fault(path, 'minor'), category: 'security' }]
      return own || (pass === 'correctness' && uses) ? [fault(path, 'major')] : []
    })
    return {
      text: JSON.stringify({ findings }),
      reads: [...shown.map(([path]) => path), ...(opensOutside ? [OTHER] : [])],
      ...(pass === 'trace' || pass === 'security'
        ? { searches: [{ name: 'Grep', input: { pattern: 'caller' } }] }
        : {}),
    }
  }
}

const HISTORIES = 80

describe('kept passes over three or more commits', () => {
  it(`never approve what the same review without them would not (${HISTORIES} histories)`, async () => {
    const onlyKept: string[] = []
    let approvedBoth = 0
    let refusedFresh = 0
    let taken = 0
    for (let seed = 0; seed < HISTORIES; seed++) {
      const roll = dice(`tries ${seed}`)
      const commits = history(seed, 3 + roll(2))
      // in half of them the trace is already as deep as the one an approval asks for
      const options: PanelOptions = {
        ...ROOMY,
        ...(seed % 2 === 0 ? { traceEffort: 'xhigh' } : {}),
        wouldApprove: async ({ panel }) => panel.blocking.length === 0,
      }
      const kept = await keptStore()
      try {
        for (const [c, at] of commits.entries()) {
          const last = c === commits.length - 1
          const input: Turn = {
            files: at.files,
            commit: sha(c + 1),
            messages: commits.slice(0, c + 1).map((_, i) => `change ${i}`),
            changed: (from) => {
              const then = commits[Number(from[0]) - 1]!
              const before = new Map(then.files.map(([path, ...rest]) => [path, rest.join()]))
              return [
                ...at.files
                  .filter(([path, ...rest]) => before.get(path) !== rest.join())
                  .map(([p]) => p),
                ...(then.outside === at.outside ? [] : [OTHER]),
              ]
            },
            options,
            reply: world(seed, at),
          }
          if (!last) {
            // stopped by a usage limit: in one part, or at the pass across when all of them finished
            const where = roll(3) === 0 ? `trace pb` : 'across'
            await turn(kept, {
              ...input,
              reply: (pass, prompt) =>
                label(prompt) === where
                  ? { over: RECORDED_PRINT_LIMIT }
                  : world(seed, at)(pass, prompt),
            })
            continue
          }
          const fresh = await turn(kept, { ...input, settings: null })
          const resumed = await turn(kept, input)
          const without = decided(fresh.result, at.files, sha(c + 1)).kind
          const with_ = decided(resumed.result, at.files, sha(c + 1)).kind
          if (with_ === 'approve' && without !== 'approve') onlyKept.push(`${seed}: ${without}`)
          if (with_ === 'approve' && without === 'approve') approvedBoth++
          if (without !== 'approve') refusedFresh++
          assert.ok(resumed.result.ok)
          taken += resumed.result.panel.big?.reused ?? 0
        }
      } finally {
        await kept.close()
      }
    }
    assert.deepEqual(onlyKept, [])
    // and there was something to get wrong: approvals, refusals and taken passes in numbers
    assert.ok(
      approvedBoth > 5 && refusedFresh > 30 && taken > HISTORIES * 3,
      `${approvedBoth} ${refusedFresh} ${taken}`,
    )
  })
})
