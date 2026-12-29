// A Comment with nothing to fix first says what holds its approval, and never that an approval waits when none follows.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { saysWhyHeld, NOT_APPROVED_WHY } from '../../src/core/approvalGates.js'
import { MAX_SUMMARY_CHARS } from '../../src/core/notifications.js'
import type { PrState, StateNote } from '../../src/core/prState.js'
import type { CleanedFinding } from '../../src/core/publisher.js'
import { clearState } from '../approvalFixtures.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { writtenReview } from '../helpers/reviewBody.js'
import { HEAD, WORKFLOW_DIFF, blocker, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const APPROVE: Setup = { publish: 'post', approve: true }
const PENDING = clearState(HEAD, { checks: 'pending' })

const fileDiff = (path: string): string[] => [
  `diff --git a/${path} b/${path}`,
  'index 111..222 100644',
  `--- a/${path}`,
  `+++ b/${path}`,
  '@@ -10,2 +10,3 @@',
  ' one',
  '+two',
  ' three',
]

const DIFF = `${['src/a.ts', 'src/refund.ts', 'src/total.ts'].flatMap(fileDiff).join('\n')}\n`

const WORKFLOW = '.github/workflows/ci.yml'
const question = finding('q1', { severity: 'minor', mustFix: FOLLOWS })

const reviewed = async (read: string[], state: PrState = PENDING, over: Setup = {}) => {
  const t = build({
    ...APPROVE,
    prState: state,
    outcome: outcomeOf({ diff: DIFF, read, unexamined: [question], kept: [nit('n1')] }),
    ...over,
  })
  t.w.commentWith(() => ({ ok: true, reviewId: 77 }))
  const step = await t.step()
  const sent = t.w.commented()[0]
  assert.ok(sent, JSON.stringify(step))
  return { step, body: sent.body }
}

describe('a Comment that only the unread files hold', () => {
  it('says how many were read only in the diff, once, and that the checks are running', async () => {
    const { step, body } = await reviewed(['src/a.ts'])
    assert.match(body, /Not approved: 2 of the 3 changed files were read only in the diff\./)
    assert.match(body, /^Checks are still running\.$/m)
    assert.doesNotMatch(body, /approval waits|files? (?:(?:was|were) )?read in full/)
    assert.equal(
      step.notification?.summary,
      'Not approved because: some changed files were reviewed from the diff only.',
    )
    assert.ok((step.notification?.summary ?? '').length <= MAX_SUMMARY_CHARS)
    assert.notEqual(step.outcome?.holdsApproval, true)
  })

  it('counts one file, and none read at all', async () => {
    const one = await reviewed(['src/a.ts', 'src/total.ts'])
    assert.match(one.body, /Not approved: 1 of the 3 changed files was read only in the diff\./)
    const none = await reviewed([])
    assert.match(none.body, /Not approved: no changed file was read in full\./)
    assert.equal(none.body.match(/read in full\./g)?.length, 1)
  })

  it('names the reason to the owner after what the notice says of the last review', async () => {
    const t = build({
      ...APPROVE,
      outcome: outcomeOf({
        diff: DIFF,
        read: ['src/a.ts'],
        unexamined: [question],
        earlier: {
          entries: [
            {
              key: 'k1',
              title: 'The loop skips the last row',
              path: 'src/a.ts',
              severity: 'minor',
              status: 'fixed',
              cited: 'src/a.ts:12',
            },
          ],
        },
      }),
    })
    t.w.commentWith(() => ({ ok: true, reviewId: 77 }))
    const step = await t.step()
    assert.equal(
      step.notification?.summary,
      'Since the last review: fixed 1, still open 0. Not approved because: some changed files were reviewed from the diff only.',
    )
  })

  it('names nothing where the repository does not approve: that is a setting of the owner', async () => {
    const { step, body } = await reviewed(['src/a.ts'], PENDING, { approve: false })
    assert.doesNotMatch(body, /Not approved|approval waits/)
    assert.equal(step.notification?.summary ?? null, null)
  })

  it('names another gate in the words its author may be told', async () => {
    const { body } = await reviewed(['src/a.ts', 'src/refund.ts', 'src/total.ts'], PENDING, {
      pull: { head: HEAD, labels: ['no-ai-approve'] },
    })
    assert.match(body, /Not approved: the pull request has the no-ai-approve label\./)
    assert.doesNotMatch(body, /approval waits/)
  })
})

describe('a state note that says an approval waits', () => {
  const note = (text: string, because: string): StateNote => ({
    text,
    because,
    blocks: true,
    ownerSide: false,
    ownLimit: false,
  })
  const running = note(
    'Checks are still running; approval waits for them.',
    'the checks are still running',
  )
  const computing = note(
    'GitHub is still working out whether there is a merge conflict; approval waits for it.',
    'GitHub is still working out whether there is a merge conflict',
  )

  it('keeps the claim only where an approval follows', () => {
    const notes = [running, computing]
    const short = { headline: 'short' as const, notApproved: 'state' as const, stateNotes: notes }
    assert.match(writtenReview({ ...short, approvalFollows: true }), /approval waits for it\./)
    for (const facts of [
      short,
      { ...short, approvalFollows: true as const, again: 1 },
      { headline: 'findings' as const, stateNotes: notes, approvalFollows: true as const },
    ]) {
      const body = writtenReview(facts)
      assert.doesNotMatch(body, /approval waits/)
      // said under the title or as a note, either way once and without the claim
      assert.match(body, /(C|c)hecks are still running\./)
      assert.match(body, /^GitHub is still working out whether there is a merge conflict\.$/m)
    }
  })
})

describe('which reasons a Comment that lists findings names', () => {
  it('leaves only the owner’s own matters and what is said another way', () => {
    assert.deepEqual(
      NOT_APPROVED_WHY.filter((why) => !saysWhyHeld(why)),
      [
        'switch_off',
        'owner_switch_off',
        'not_opted_in',
        'not_posting',
        'paused',
        'skipped',
        'hidden_in_code',
        'scan_signal',
        'own_review',
        'taken_off',
        'stale_rule',
        'light_read',
        'not_reread',
        'state',
        'unspecified',
      ],
    )
  })
})

/** A Comment with findings, over the same three files, as `over` and `spec` say. */
async function commented(spec: Parameters<typeof outcomeOf>[0], over: Setup = {}) {
  const t = build({ ...APPROVE, outcome: outcomeOf({ diff: DIFF, ...spec }), ...over })
  t.w.commentWith(() => ({ ok: true, reviewId: 77 }))
  const step = await t.step()
  return { body: t.w.commented()[0]?.body ?? '', summary: step.notification?.summary ?? '' }
}

const EVERY = ['src/a.ts', 'src/refund.ts', 'src/total.ts']
const LEFT = /Not approved: approving is left to the reviewer\./
const minor = finding('m1', { severity: 'minor', mustFix: FOLLOWS })

describe('what stands to be fixed first', () => {
  it('is what holds the approval, also where fix_first = false shows no fix', async () => {
    const { body, summary } = await commented(
      { read: ['src/a.ts'], kept: [blocker('b1')] },
      { fixFirst: false },
    )
    assert.doesNotMatch(body, /Not approved/)
    assert.doesNotMatch(summary, /Not approved/)
  })
})

describe('a finding the verdict itself holds on', () => {
  const cases: [string, Parameters<typeof outcomeOf>[0], Setup][] = [
    ['one the verifier dropped', { read: EVERY, kept: [minor], dropped: [major('d1')] }, {}],
    [
      'one lowered to a nit',
      { read: EVERY, kept: [minor], lowered: [major('l1')] },
      { loweredHoldsApproval: true },
    ],
    [
      'one a note set aside, while checks run',
      { read: EVERY, unexamined: [question], noteAside: [{ finding: minor, noteId: 'n1' }] },
      { prState: PENDING },
    ],
  ]
  for (const [name, spec, over] of cases) {
    it(`is said of ${name}`, async () => {
      const { body, summary } = await commented(spec, over)
      assert.match(body, LEFT)
      assert.match(summary, /Not approved because: /)
    })
  }
})

describe('a review without its folded part', () => {
  for (const footerStyle of ['names', 'one_line'] as const) {
    it(`counts what was read once (${footerStyle})`, async () => {
      const { body } = await commented(
        { read: ['src/a.ts'], unexamined: [question] },
        { footerStyle },
      )
      assert.match(body, /2 of the 3 changed files were read only in the diff\./)
      assert.match(body, /^Only in the diff: `refund\.ts` and `total\.ts`\.$/m)
      assert.doesNotMatch(body, /files? (?:(?:was|were) )?read in full/)
    })
  }
})

describe('the count of what holds the approval', () => {
  it('leaves out a file the reading pass opened', () => {
    const body = writtenReview({
      notApproved: 'unspecified',
      heldBy: 'unread',
      findings: { blocking: [], questions: [question as CleanedFinding], dropped: [], nits: [] },
      notOpened: ['src/refund.ts'],
      openedOnly: ['docs/a.md'],
    })
    assert.match(body, /Not approved: 1 of the 3 changed files was read only in the diff\./)
  })
})

describe('a second reading that lost a finding', () => {
  const lost = {
    notApproved: 'light_read' as const,
    unreadAnswers: [{ reading: 'second' as const, count: 1 }],
  }

  it('is not said to have failed to finish', () => {
    const body = writtenReview(lost)
    assert.match(body, /Not approved: a finding of the second, deeper reading could not be read\./)
    assert.doesNotMatch(body, /did not finish/)
    assert.match(writtenReview({ notApproved: 'light_read' }), /did not finish/)
  })
})

describe('a long notice to the owner', () => {
  it('keeps the reason and is cut before it', async () => {
    const outcome = outcomeOf({
      diff: WORKFLOW_DIFF,
      unexamined: [finding('q3', { severity: 'minor', mustFix: FOLLOWS, path: WORKFLOW })],
    })
    // what the owner is told ahead of the reason: a second reading that the budget stopped
    outcome.panel.deepTraceBudget = { leftUsd: 1, totalUsd: 5, setting: 'review_budget_usd' }
    const t = build({ ...APPROVE, outcome })
    t.w.commentWith(() => ({ ok: true, reviewId: 77 }))
    const summary = (await t.step()).notification?.summary ?? ''
    assert.ok(summary.length <= MAX_SUMMARY_CHARS, String(summary.length))
    assert.match(summary, /^The final check did not finish: .*\u2026 Not approved because: /)
    assert.ok(summary.endsWith('secrets or infrastructure).'), summary)
  })
})
