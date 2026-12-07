// A property test through the real policy and the real publish step: over thousands of seeded random
// inputs, an approval is written exactly when every gate holds at the decision and again at the last look and
// both switches are on, a write never happens beside one, and nothing ever asks the writer for anything but a
// draft, a Comment or an approval. The oracle restates the gates field by field, apart from the code under test.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PrState } from '../../src/core/prState.js'
import { clearState } from '../approvalFixtures.js'
import { HEAD, blocker, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { OWNER } from '../fixtures/github.js'
import type { PullOptions } from '../fixtures/github.js'

function prng(seed: number): () => number {
  let t = seed
  return () => {
    t = (t + 0x6d2b79f5) | 0
    let x = Math.imul(t ^ (t >>> 15), 1 | t)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

const OTHER_HEAD = 'd'.repeat(40)

/** Whether a state allows an approval, restated field by field. */
function stateAllows(state: PrState | 'throws' | undefined, accepted: boolean): boolean {
  if (state === 'throws') return false
  const s = state ?? clearState(HEAD)
  if (s.headSha !== HEAD || s.state !== 'open' || s.draft || s.mergeGates) return false
  if (s.conflicts !== 'clean') return false
  if (s.checks !== 'passing' && s.checks !== 'none_required') return false
  if (s.behind !== false && s.requiresUpToDate !== 'no') return false
  if (s.behind === false && s.requiresUpToDate === 'unknown') return true
  return s.staleApprovalRule === 'on' || accepted
}

const STATES: (PrState | 'throws' | undefined)[] = [
  undefined,
  undefined,
  undefined,
  clearState(HEAD, { checks: 'none_required' }),
  clearState(HEAD, { checks: 'failing' }),
  clearState(HEAD, { checks: 'pending' }),
  clearState(HEAD, { checks: 'unreadable' }),
  clearState(HEAD, { conflicts: 'conflicting' }),
  clearState(HEAD, { conflicts: 'computing' }),
  clearState(HEAD, { behind: true, requiresUpToDate: 'yes' }),
  clearState(HEAD, { behind: true, requiresUpToDate: 'no' }),
  clearState(HEAD, { behind: 'unknown', requiresUpToDate: 'unknown' }),
  clearState(HEAD, { behind: false, requiresUpToDate: 'unknown' }),
  clearState(HEAD, { staleApprovalRule: 'off' }),
  clearState(HEAD, { staleApprovalRule: 'unreadable' }),
  clearState(HEAD, { mergeGates: true, checks: 'unknown' }),
  clearState(HEAD, { draft: true }),
  clearState(OTHER_HEAD),
  'throws',
]

describe('property: an approval is written exactly when every gate holds, at both looks, with both switches on', () => {
  it('holds over 4000 seeded random inputs', async () => {
    const rand = prng(20261207)
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
    const flip = (yes = 0.5): boolean => rand() < yes
    /** The good value most of the time, so that approvals are reached, and a random other one otherwise. */
    const mostly = <T>(good: T, others: readonly T[], odds = 0.93): T =>
      rand() < odds ? good : pick(others)
    let approvals = 0
    let comments = 0

    for (let n = 0; n < 4000; n++) {
      const publish = mostly('post' as const, ['draft'] as const)
      const approve = flip(0.95)
      const ownerSwitch = flip(0.95)
      const acceptStale = flip(0.3)
      const paused = flip(0.04)
      const pin = mostly<string | null>('5001', [null, '9'])
      const switchOn = mostly<boolean | undefined>(true, [false, undefined], 0.9)
      const labels = mostly<string[]>([], [['no-ai-approve'], ['No-AI-Approve'], ['bug']])
      const state = mostly(undefined, STATES, 0.8)
      const outcomeKind = pick([
        'clean',
        'clean',
        'clean',
        'nits',
        'blocker',
        'question',
        'dropped',
      ] as const)
      const outcome =
        outcomeKind === 'clean'
          ? outcomeOf()
          : outcomeKind === 'nits'
            ? outcomeOf({ kept: [nit()] })
            : outcomeKind === 'blocker'
              ? outcomeOf({ kept: [blocker()] })
              : outcomeKind === 'question'
                ? outcomeOf({ disputed: [major('q')] })
                : outcomeOf({ dropped: [major('d')] })

      // what changes between the decision and the write
      const ownerSwitchLater = mostly<boolean | undefined>(undefined, [false, true], 0.95)
      const pausedLater = mostly<boolean | 'throws' | undefined>(undefined, [true, 'throws'], 0.95)
      const approveLater = mostly<boolean | undefined>(undefined, [false], 0.95)
      const publishLater = mostly<'draft' | null | undefined>(undefined, ['draft', null], 0.95)
      const acceptStaleLater = mostly<boolean | undefined>(undefined, [true, false], 0.9)
      const stateLater = mostly(undefined, STATES.slice(3), 0.9)
      const after: PullOptions = { head: mostly(HEAD, [OTHER_HEAD]) }
      if (flip(0.05)) after.labels = ['no-ai-approve']
      if (flip(0.05)) after.users = ['somebody-else']

      const setup: Setup = {
        publish,
        approve,
        ownerSwitch,
        acceptStale,
        paused,
        pin,
        outcome,
        pull: { head: HEAD, labels },
        after,
        ...(state === undefined ? {} : { prState: state }),
        ...(switchOn === undefined ? {} : { approvalSwitch: switchOn }),
        ...(ownerSwitchLater === undefined ? {} : { ownerSwitchLater }),
        ...(pausedLater === undefined ? {} : { pausedLater }),
        ...(approveLater === undefined ? {} : { approveLater }),
        ...(publishLater === undefined ? {} : { publishLater }),
        ...(acceptStaleLater === undefined ? {} : { acceptStaleLater }),
        ...(stateLater === undefined ? {} : { prStateLater: stateLater }),
      }
      const t = build(setup)
      await t.step()

      const noBlocker = outcomeKind === 'clean' || outcomeKind === 'nits'
      const labelBlocks = (list: readonly string[]): boolean =>
        list.some((l) => l.toLowerCase() === 'no-ai-approve')
      const decisionOk =
        switchOn === true &&
        publish === 'post' &&
        approve &&
        pin === '5001' &&
        ownerSwitch &&
        !paused &&
        !labelBlocks(labels) &&
        noBlocker &&
        stateAllows(state, acceptStale)
      const lookOk =
        (ownerSwitchLater ?? ownerSwitch) &&
        pausedLater !== true &&
        pausedLater !== 'throws' &&
        (approveLater ?? approve) &&
        (publishLater === undefined ? publish : publishLater) === 'post' &&
        after.head === HEAD &&
        !labelBlocks(after.labels ?? []) &&
        (after.users === undefined || after.users.includes(OWNER)) &&
        stateAllows(stateLater === undefined ? state : stateLater, acceptStaleLater ?? acceptStale)
      const expected = decisionOk && lookOk

      const approved = t.w.approved().length
      assert.equal(approved, expected ? 1 : 0, JSON.stringify(setup))
      if (switchOn !== true)
        assert.equal(approved, 0, 'the switch in code off is never an approval')
      if (approved === 1) {
        approvals++
        assert.equal(t.logs.length, 1, 'the record was written first')
        assert.deepEqual([t.w.commented(), t.w.created()], [[], []], 'no review beside it')
      } else assert.equal(t.logs.length, 0, 'no record of an approval that was not written')
      comments += t.w.commented().length

      const called = new Set(t.w.calls.map((c) => c.method))
      for (const method of called) {
        assert.ok(
          ['createPendingReview', 'createCommentReview', 'createApprovalReview'].includes(method),
          `the writer was asked for ${method}`,
        )
      }
      assert.ok(t.w.calls.length <= 1, 'at most one write per review')
    }
    assert.ok(approvals > 100, `only ${approvals} approvals were generated`)
    assert.ok(comments > 100, `only ${comments} Comments were generated`)
  })

  it('with the switch in code left alone, nothing is ever approved, for the best possible inputs', async () => {
    for (let n = 0; n < 300; n++) {
      const t = build({
        publish: 'post',
        approve: true,
        outcome: outcomeOf(n % 2 === 0 ? {} : { kept: [nit()] }),
      })
      await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.logs.length, 0)
    }
  })
})
