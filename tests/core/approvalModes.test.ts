// The approval modes through the real policy: what `strict`, `balanced` and `lenient` let an approval carry. Each
// condition is shown both ways, the gates before the mode are shown to still apply, and a seeded property test
// restates the rule apart from the code under test.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  NEEDS_YOU_SUMMARIES,
  approvesWithMinors,
  decideWithSwitch,
} from '../../src/core/publication-policy.js'
import type {
  ApprovalInput,
  Decision,
  PolicyInput,
  ReviewVerdict,
} from '../../src/core/publication-types.js'
import { clearState, openApproval, standing } from '../approvalFixtures.js'

const HEAD = 'a'.repeat(40)

type Counts = {
  minors?: number
  majors?: number
  security?: number
  intent?: number
}

/** A REVISE (or a PASS when nothing blocks) whose blocking findings are split as given. */
const verdictOf = (counts: Counts = {}, over: Partial<ReviewVerdict> = {}): ReviewVerdict => {
  const { minors = 0, majors = 0, security = 0, intent = 0 } = counts
  const blocking = minors + majors + security + intent
  return {
    gate: blocking > 0 ? 'REVISE' : 'PASS',
    reasons: [],
    reviewedHead: HEAD,
    blocking,
    blockingMinors: minors,
    blockingMajors: majors,
    blockingSecurity: security,
    blockingIntent: intent,
    // every minor can follow the merge, unless a test says otherwise
    minorsCleared: minors + (over.questionMinors ?? 0),
    dropped: 0,
    refutedTrace: 0,
    questions: 0,
    nits: 0,
    earlierFixed: 0,
    earlierStill: 0,
    earlierUnsure: 0,
    lowered: 0,
    notOpened: [],
    riskFiles: [],
    lensesRan: ['correctness', 'intent'],
    redactions: 0,
    tooBig: false,
    unreadFiles: 0,
    deletionsUnsearched: false,
    ...over,
  }
}

const inputOf = (
  verdict: ReviewVerdict,
  approval: Partial<ApprovalInput> = {},
  rest: Partial<PolicyInput> = {},
): PolicyInput => ({
  verdict,
  currentHead: HEAD,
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
  files: [{ path: 'src/app.ts', oldPath: null, changedLines: ['+const a = 1'] }],
  preTrust: { hit: false, signals: [] },
  publish: 'post',
  approval: openApproval(HEAD, approval),
  ...rest,
})

const decide = (
  counts: Counts,
  approval: Partial<ApprovalInput> = {},
  over: Partial<ReviewVerdict> = {},
  rest: Partial<PolicyInput> = {},
): Decision => decideWithSwitch(inputOf(verdictOf(counts, over), approval, rest), true)

const WITH_COMMENTS: Decision = { kind: 'approve', reason: 'approved_with_comments' }
const COMMENT: Decision = { kind: 'comment', reason: 'findings' }
const CLEAN: Decision = { kind: 'approve', reason: 'clean_pass_opted_in' }
/** The Comment an approval with comments becomes when a gate refuses it: it says which gate. */
const refusedBy = (why: string): Decision =>
  ({ kind: 'comment', reason: 'findings', notApproved: why }) as Decision

describe('a finding set aside by a note and note_aside_holds_approval', () => {
  const HELD = { heldByNote: 1 }

  it('control: the same reviews approve when no note set anything aside', () => {
    assert.deepEqual(decide({}), CLEAN)
    assert.deepEqual(decide({ minors: 1 }), WITH_COMMENTS)
    assert.deepEqual(decide({}, {}, { heldByNote: 0 }), CLEAN)
  })

  const TOLD: Decision = {
    kind: 'needs-you',
    reason: 'note_set_aside',
    summary: NEEDS_YOU_SUMMARIES.note_set_aside,
    draftAllowed: false,
  }
  const TOLD_WITH_DRAFT: Decision = { ...TOLD, draftAllowed: true }
  const drafting = (
    counts: Counts,
    approval: Partial<ApprovalInput>,
    over: Partial<ReviewVerdict>,
  ) => decideWithSwitch(inputOf(verdictOf(counts, over), approval, { publish: 'draft' }), true)

  describe('with the setting on, which is the default, and the note rule the only thing in the way', () => {
    it('tells the owner it needs him, and never approves or posts, whatever the count', () => {
      for (const heldByNote of [1, 3]) {
        assert.deepEqual(decide({}, {}, { heldByNote }), TOLD)
      }
    })

    it('holds the same for an explicit true and for a value that is not a boolean', () => {
      for (const setting of [true, 'no', 0, null]) {
        const approval = { noteAsideHoldsApproval: setting as unknown as boolean }
        assert.deepEqual(decide({}, approval, HELD), TOLD, String(setting))
        assert.deepEqual(decide({ minors: 1 }, approval, HELD), TOLD_WITH_DRAFT, String(setting))
      }
    })

    it('tells the owner for a repository that does not post, for a paused queue and for a dry run alike', () => {
      assert.deepEqual(drafting({}, {}, HELD), TOLD)
      assert.deepEqual(decide({}, {}, HELD, { paused: true }), TOLD)
      assert.deepEqual(drafting({}, {}, { ...HELD, nits: 1 }), TOLD_WITH_DRAFT)
    })

    it('tells the owner of a REVISE with only minors the mode would approve, not posting or paused, as it does for a PASS with nits', () => {
      for (const approvalMode of ['balanced', 'lenient'] as const) {
        const approval = { approvalMode }
        assert.deepEqual(
          decideWithSwitch(
            inputOf(verdictOf({ minors: 1 }, HELD), approval, { publish: 'draft' }),
            true,
          ),
          TOLD_WITH_DRAFT,
          `draft ${approvalMode}`,
        )
        assert.deepEqual(
          decide({ minors: 1 }, approval, HELD, { paused: true }),
          TOLD_WITH_DRAFT,
          `paused ${approvalMode}`,
        )
      }
      // a mode that would not approve the minors anyway leaves its own draft
      const strict = { approvalMode: 'strict' as const }
      assert.deepEqual(decide({ minors: 1 }, strict, HELD, { paused: true }), {
        kind: 'draft',
        reason: 'gate_revise',
      })
      assert.deepEqual(decide({ majors: 1 }, { approvalMode: 'lenient' }, HELD, { paused: true }), {
        kind: 'draft',
        reason: 'gate_revise',
      })
    })

    it('allows a private draft only when nits or refuted trace candidates are left to show', () => {
      assert.deepEqual(decide({}, {}, { ...HELD, nits: 1 }), TOLD_WITH_DRAFT)
      assert.deepEqual(decide({}, {}, { ...HELD, dropped: 1, refutedTrace: 1 }), TOLD_WITH_DRAFT)
      assert.deepEqual(decide({}, {}, HELD), TOLD)
    })

    it('does not approve with comments either, in any mode', () => {
      for (const approvalMode of ['balanced', 'lenient'] as const) {
        assert.deepEqual(
          decide({ minors: 1 }, { approvalMode }, HELD),
          TOLD_WITH_DRAFT,
          approvalMode,
        )
      }
      assert.deepEqual(decide({ minors: 1 }, { approvalMode: 'strict' }, HELD), COMMENT)
    })

    it('leaves the question that stands beside a set-aside finding as its own Comment', () => {
      assert.deepEqual(decide({}, {}, { heldByNote: 1, questions: 1 }), {
        kind: 'comment',
        reason: 'findings',
      })
    })
  })

  describe('with the setting on and something else in the way of an approval', () => {
    /** What the review decides, with a note set aside and without one: the note must change nothing. */
    const sameWithoutNote = (
      counts: Counts,
      approval: Partial<ApprovalInput>,
      over: Partial<ReviewVerdict> = {},
      rest: Partial<PolicyInput> = {},
      enabled = true,
    ): Decision => {
      const withNote = decideWithSwitch(
        inputOf(verdictOf(counts, { ...over, ...HELD }), approval, rest),
        enabled,
      )
      const without = decideWithSwitch(inputOf(verdictOf(counts, over), approval, rest), enabled)
      assert.deepEqual(withNote, without)
      return withNote
    }
    const notApprovedOf = (d: Decision): unknown =>
      d.kind === 'comment' ? d.notApproved : undefined

    it('says approving is switched off, not that a note set a finding aside', () => {
      assert.equal(notApprovedOf(sameWithoutNote({}, {}, {}, {}, false)), 'switch_off')
      assert.equal(notApprovedOf(sameWithoutNote({}, { ownerSwitch: false })), 'owner_switch_off')
    })

    it('says the repository is not opted in to approving', () => {
      const optIn = { approve: false, repositoryId: '1001' }
      assert.equal(notApprovedOf(sameWithoutNote({}, {}, {}, { optIn })), 'not_opted_in')
    })

    it('names a gate on the pull request, a label, an unreadable state or a state that is not ready', () => {
      assert.equal(
        notApprovedOf(sameWithoutNote({}, {}, {}, { labels: ['no-ai-approve'] })),
        'label',
      )
      assert.equal(notApprovedOf(sameWithoutNote({}, { state: null })), 'unreadable')
      const failing = { state: clearState(HEAD, { checks: 'failing' }) }
      assert.equal(notApprovedOf(sameWithoutNote({}, failing)), 'state')
    })

    it('leaves a standing finding, a held dropped one and a held lowered one to their own outcomes', () => {
      assert.deepEqual(sameWithoutNote({ majors: 1 }, {}), COMMENT)
      assert.equal(notApprovedOf(sameWithoutNote({}, {}, { dropped: 1 })), 'dropped')
      const holds = { loweredHoldsApproval: true }
      assert.equal(notApprovedOf(sameWithoutNote({}, holds, { lowered: 1, nits: 1 })), 'lowered')
    })

    it('a repository that does not post is decided as it would be without notes when approving is also off for it', () => {
      const optIn = { approve: false, repositoryId: '1001' }
      for (const over of [{}, { nits: 2 }]) {
        const withNote = decideWithSwitch(
          inputOf(verdictOf({}, { ...over, ...HELD }), {}, { publish: 'draft', optIn }),
          true,
        )
        const without = decideWithSwitch(
          inputOf(verdictOf({}, over), {}, { publish: 'draft', optIn }),
          true,
        )
        assert.deepEqual(withNote, without, JSON.stringify(over))
        assert.notEqual(withNote.kind, 'needs-you', JSON.stringify(over))
      }
    })

    it('a repository that does not post is told only when the note is all that is left: a label, an unrun intent lens, unread files, a sensitive file or unsearched deletions decide as without the note', () => {
      const cases: [string, Partial<ReviewVerdict>, Partial<PolicyInput>][] = [
        ['label', {}, { labels: ['no-ai-approve'] }],
        ['intent lens not run', { lensesRan: ['correctness'] }, {}],
        ['unread files', { unreadFiles: 2 }, {}],
        [
          'sensitive file',
          {},
          { files: [{ path: '.github/workflows/ci.yml', oldPath: null, changedLines: ['+x'] }] },
        ],
        ['deletions not searched', { deletionsUnsearched: true }, {}],
      ]
      for (const [name, over, rest] of cases) {
        for (const nits of [0, 1]) {
          const base = { ...over, nits }
          const withNote = decideWithSwitch(
            inputOf(verdictOf({}, { ...base, ...HELD }), {}, { publish: 'draft', ...rest }),
            true,
          )
          const without = decideWithSwitch(
            inputOf(verdictOf({}, base), {}, { publish: 'draft', ...rest }),
            true,
          )
          assert.deepEqual(withNote, without, name)
          assert.notEqual(withNote.kind, 'needs-you', name)
        }
      }
    })

    it('a REVISE with minors that approving is off for is the same Comment with or without a note', () => {
      const d = sameWithoutNote({ minors: 1 }, {}, {}, {}, false)
      assert.equal(notApprovedOf(d), 'switch_off')
    })
  })

  describe('with the setting off', () => {
    const OFF = { noteAsideHoldsApproval: false }

    it('approves a clean review whose finding a note set aside, when every other gate passes', () => {
      assert.deepEqual(decide({}, OFF, HELD), CLEAN)
      assert.deepEqual(decide({}, OFF, { heldByNote: 4, nits: 2 }), CLEAN)
    })

    it('approves with comments in the modes that allow them, and not in strict', () => {
      assert.deepEqual(
        decide({ minors: 1 }, { ...OFF, approvalMode: 'balanced' }, HELD),
        WITH_COMMENTS,
      )
      assert.deepEqual(
        decide({ minors: 1 }, { ...OFF, approvalMode: 'lenient' }, HELD),
        WITH_COMMENTS,
      )
      assert.deepEqual(decide({ minors: 1 }, { ...OFF, approvalMode: 'strict' }, HELD), COMMENT)
    })

    it('never approves past another gate: the decision is the one without the note, with its own reason', () => {
      const gates: Partial<PolicyInput>[] = [
        { paused: true },
        { labels: ['no-ai-approve'] },
        { optIn: { approve: false, repositoryId: '1001' } },
      ]
      for (const rest of gates) {
        const d = decide({}, OFF, HELD, rest)
        assert.notEqual(d.kind, 'approve', JSON.stringify(rest))
        assert.deepEqual(d, decide({}, OFF, {}, rest), JSON.stringify(rest))
      }
      const unreadable = decide({}, { ...OFF, state: null }, HELD)
      assert.deepEqual(unreadable, {
        kind: 'comment',
        reason: 'no_blocking',
        notApproved: 'unreadable',
      })
      const notReady = decide({}, { ...OFF, state: clearState(HEAD, { checks: 'failing' }) }, HELD)
      assert.deepEqual(notReady, { kind: 'comment', reason: 'no_blocking', notApproved: 'state' })
    })

    it('does not approve beside a finding that stands, a held dropped one or a question', () => {
      assert.deepEqual(decide({ majors: 1 }, OFF, HELD), COMMENT)
      assert.notEqual(decide({}, OFF, { ...HELD, dropped: 1 }).kind, 'approve')
      assert.notEqual(decide({}, OFF, { ...HELD, questions: 1 }).kind, 'approve')
    })

    it('never approves for a repository that does not post', () => {
      const d = decideWithSwitch(inputOf(verdictOf({}, HELD), OFF, { publish: 'draft' }), true)
      assert.notEqual(d.kind, 'approve')
    })
  })

  it('treats a count that is not a whole number as a malformed verdict', () => {
    const d = decide({}, {}, { heldByNote: -1 })
    assert.equal(d.kind, 'needs-you')
    assert.equal(d.reason, 'malformed_verdict')
  })
})

describe('approval modes', () => {
  describe('strict', () => {
    it('approves a clean review, with nits beside it', () => {
      assert.deepEqual(decide({}, { approvalMode: 'strict' }), CLEAN)
      assert.deepEqual(decide({}, { approvalMode: 'strict' }, { nits: 4 }), CLEAN)
    })

    it('never approves a review with a minor', () => {
      for (const minors of [1, 2, 5, 6]) {
        assert.deepEqual(decide({ minors }, { approvalMode: 'strict' }), COMMENT, `${minors}`)
      }
    })
  })

  describe('balanced', () => {
    it('is the mode when the repository says nothing', () => {
      assert.deepEqual(decide({ minors: 1 }), WITH_COMMENTS)
      assert.deepEqual(decide({ minors: 1 }, { approvalMode: 'balanced' }), WITH_COMMENTS)
    })

    it('approves with any number of minors that can follow, and with nits beside them', () => {
      for (const minors of [1, 5, 6, 40]) {
        assert.deepEqual(decide({ minors }), WITH_COMMENTS, `${minors}`)
      }
      assert.deepEqual(decide({ minors: 3 }, {}, { nits: 7 }), WITH_COMMENTS)
    })

    it('comments, and does not approve, when one minor was not answered "it can follow"', () => {
      assert.deepEqual(decide({ minors: 1 }, {}, { minorsCleared: 0 }), COMMENT)
      assert.deepEqual(decide({ minors: 6 }, {}, { minorsCleared: 5 }), COMMENT)
    })

    it('is still a clean approval when nothing above a nit survived', () => {
      assert.deepEqual(decide({}), CLEAN)
    })

    it('does not approve beside a major or blocker, however few the minors', () => {
      assert.deepEqual(decide({ majors: 1 }), COMMENT)
      assert.deepEqual(decide({ majors: 1, minors: 1 }), COMMENT)
    })

    it('does not approve beside a security finding, at any severity', () => {
      assert.deepEqual(decide({ security: 1 }), COMMENT)
      assert.deepEqual(decide({ security: 1, minors: 2 }), COMMENT)
    })

    it('does not approve beside a finding from the intent lens', () => {
      assert.deepEqual(decide({ intent: 1 }), COMMENT)
      assert.deepEqual(decide({ intent: 1, minors: 2 }), COMMENT)
    })

    it('does not approve beside an open question', () => {
      assert.deepEqual(decide({ minors: 2 }, {}, { questions: 1 }), COMMENT)
    })

    it('does not approve beside a dropped finding that holds', () => {
      assert.deepEqual(decide({ minors: 2 }, {}, { dropped: 1 }), COMMENT)
      // a refuted trace candidate holds nothing by default, and holds with refuted_holds_approval = "all"
      const refuted = { dropped: 1, refutedTrace: 1 }
      assert.deepEqual(decide({ minors: 2 }, {}, refuted), WITH_COMMENTS)
      assert.deepEqual(decide({ minors: 2 }, { refutedHoldsApproval: 'all' }, refuted), COMMENT)
    })

    it('approves beside a lowered finding unless the repository makes it hold', () => {
      assert.deepEqual(decide({ minors: 2 }, {}, { lowered: 1, nits: 1 }), WITH_COMMENTS)
      assert.deepEqual(
        decide({ minors: 2 }, { loweredHoldsApproval: true }, { lowered: 1, nits: 1 }),
        COMMENT,
      )
      assert.deepEqual(
        decide({ minors: 2 }, { loweredHoldsApproval: false }, { lowered: 1, nits: 1 }),
        WITH_COMMENTS,
      )
    })
  })

  describe('lenient', () => {
    const lenient: Partial<ApprovalInput> = { approvalMode: 'lenient' }

    it('approves with any number of minors', () => {
      for (const minors of [1, 5, 6, 7, 30]) {
        assert.deepEqual(decide({ minors }, lenient), WITH_COMMENTS, `${minors}`)
      }
    })

    it('still never approves beside a major, a security finding, an intent finding or a question', () => {
      assert.deepEqual(decide({ majors: 1, minors: 3 }, lenient), COMMENT)
      assert.deepEqual(decide({ security: 1, minors: 3 }, lenient), COMMENT)
      assert.deepEqual(decide({ intent: 1, minors: 3 }, lenient), COMMENT)
      assert.deepEqual(decide({ minors: 3 }, lenient, { questions: 1 }), COMMENT)
      assert.deepEqual(decide({ minors: 3 }, lenient, { dropped: 1 }), COMMENT)
    })
  })

  describe('a value the policy does not know', () => {
    it('behaves as strict', () => {
      for (const odd of ['', 'Balanced', 'LENIENT', 'relaxed', 'off', 1, null, true]) {
        const approval = { approvalMode: odd } as unknown as Partial<ApprovalInput>
        assert.deepEqual(decide({ minors: 1 }, approval), COMMENT, String(odd))
        assert.deepEqual(decide({}, approval), CLEAN, 'a clean review is unaffected')
      }
    })
  })

  describe('every gate before the mode still applies', () => {
    it('a repository that drafts leaves a draft, whatever the mode', () => {
      for (const mode of ['strict', 'balanced', 'lenient'] as const) {
        const d = decide({ minors: 1 }, { approvalMode: mode }, {}, { publish: 'draft' })
        assert.deepEqual(d, { kind: 'draft', reason: 'gate_revise' }, mode)
      }
    })

    it('a paused queue does not approve with comments', () => {
      assert.deepEqual(decide({ minors: 1 }, {}, {}, { paused: true }), {
        kind: 'draft',
        reason: 'gate_revise',
      })
    })

    it('the owner switch, the label, the unread files, the intent lens and the pull request state each hold it back as a Comment that says why', () => {
      assert.deepEqual(decide({ minors: 1 }, { ownerSwitch: false }), refusedBy('owner_switch_off'))
      assert.deepEqual(
        decide({ minors: 1 }, {}, {}, { labels: ['no-ai-approve'] }),
        refusedBy('label'),
      )
      assert.deepEqual(decide({ minors: 1 }, {}, { unreadFiles: 2 }), refusedBy('unread'))
      assert.deepEqual(decide({ minors: 1 }, {}, { lensesRan: ['correctness'] }), refusedBy('lens'))
      assert.deepEqual(decide({ minors: 1 }, { state: null }), refusedBy('unreadable'))
      assert.deepEqual(
        decide({ minors: 1 }, { requireFullRead: false }, { unreadFiles: 2 }),
        WITH_COMMENTS,
      )
    })

    it('another reviewer’s standing request for changes holds it back, and the Comment says so', () => {
      const state = clearState(HEAD, { changeRequestedBy: [standing('quinn-reviewer')] })
      assert.deepEqual(decide({ minors: 1 }, { state }), refusedBy('others_changes_requested'))
      assert.deepEqual(decide({ minors: 1 }, { state, holdForOthers: false }), WITH_COMMENTS)
    })

    it('a check that is not passing holds it back, and the Comment says so', () => {
      const state = clearState(HEAD, { checks: 'pending' })
      assert.deepEqual(decide({ minors: 1 }, { state }), refusedBy('state'))
    })

    it('an outside contributor, a fork and an unlistable team go to the owner whatever the minors', () => {
      const facts = (over: Partial<PolicyInput['facts']>): Partial<PolicyInput> => ({
        facts: { ...inputOf(verdictOf()).facts, ...over },
      })
      const reasonOf = (rest: Partial<PolicyInput>): string => {
        const d = decide({ minors: 1 }, {}, {}, rest)
        assert.equal(d.kind, 'needs-you')
        return d.reason
      }
      assert.equal(reasonOf(facts({ authorAssociation: 'NONE' })), 'untrusted_author')
      assert.equal(reasonOf(facts({ fork: true })), 'fork')
      assert.equal(reasonOf(facts({ teamsListable: false })), 'teams_not_listable')
    })

    it('a sensitive change is posted and never approved', () => {
      const files = [{ path: '.github/workflows/ci.yml', oldPath: null, changedLines: ['+x'] }]
      assert.deepEqual(decide({ minors: 1 }, {}, {}, { files }), refusedBy('sensitive_files'))
    })

    it('a moved head, a pre-trust hit, a cut diff and a gate reason never reach the mode', () => {
      assert.equal(decide({ minors: 1 }, {}, {}, { currentHead: 'b'.repeat(40) }).kind, 'needs-you')
      assert.equal(
        decide({ minors: 1 }, {}, {}, { preTrust: { hit: true, signals: [] } }).kind,
        'needs-you',
      )
      assert.equal(decide({ minors: 1 }, {}, { tooBig: true }).kind, 'needs-you')
      assert.equal(decide({ minors: 1 }, {}, { reasons: ['diff_truncated'] }).kind, 'needs-you')
      assert.equal(decide({ minors: 1 }, {}, { gate: 'STOP' }).kind, 'needs-you')
    })

    it('a repository that did not opt in does not approve with comments', () => {
      const d = decideWithSwitch(
        inputOf(verdictOf({ minors: 1 }), {}, { optIn: { approve: false, repositoryId: '1001' } }),
        true,
      )
      assert.deepEqual(d, refusedBy('not_opted_in'))
    })

    it('with the switch in code off nothing approves', () => {
      assert.deepEqual(
        decideWithSwitch(inputOf(verdictOf({ minors: 1 })), false),
        refusedBy('switch_off'),
      )
    })
  })

  describe('a verdict whose counts do not agree', () => {
    const malformed = (over: Partial<ReviewVerdict>): string => {
      const d = decideWithSwitch(inputOf(verdictOf({ minors: 1 }, over)), true)
      assert.equal(d.kind, 'needs-you')
      return d.reason
    }

    it('is malformed when a part is missing, fractional or negative', () => {
      for (const key of [
        'blockingMinors',
        'blockingMajors',
        'blockingSecurity',
        'blockingIntent',
      ] as const) {
        const missing = { [key]: undefined } as unknown as Partial<ReviewVerdict>
        assert.equal(malformed(missing), 'malformed_verdict', `${key} missing`)
        assert.equal(malformed({ [key]: -1 }), 'malformed_verdict', `${key} negative`)
        assert.equal(malformed({ [key]: 0.5 }), 'malformed_verdict', `${key} fractional`)
      }
    })

    it('is malformed when the parts do not add up to blocking', () => {
      assert.equal(malformed({ blocking: 2 }), 'malformed_verdict')
      assert.equal(malformed({ blocking: 0 }), 'malformed_verdict')
      assert.equal(malformed({ blockingMajors: 1 }), 'malformed_verdict')
    })
  })

  describe('approvesWithMinors, the review part of the answer', () => {
    it('is the same answer the policy gives when every gate holds', () => {
      assert.equal(approvesWithMinors(verdictOf({ minors: 2 }), null), true)
      assert.equal(approvesWithMinors(verdictOf({ minors: 6 }, { minorsCleared: 5 }), null), false)
      assert.equal(
        approvesWithMinors(
          verdictOf({ minors: 6 }, { minorsCleared: 0 }),
          openApproval(HEAD, { approvalMode: 'lenient' }),
        ),
        true,
      )
      assert.equal(
        approvesWithMinors(
          verdictOf({ minors: 2 }),
          openApproval(HEAD, { approvalMode: 'strict' }),
        ),
        false,
      )
      assert.equal(approvesWithMinors(verdictOf({}), null), false, 'a PASS has no minors to carry')
    })
  })
})

// A seeded property test over verdicts and modes. The oracle restates the rule field by field: an approval with
// comments needs a minor (a minor question is one), no major, security or intent finding, no question that is not a minor, no dropped finding that holds, and (balanced) no
// minor that was not answered "it can follow".
describe('approval modes, over random verdicts', () => {
  function prng(seed: number): () => number {
    let t = seed
    return () => {
      t = (t + 0x6d2b79f5) | 0
      let x = Math.imul(t ^ (t >>> 15), 1 | t)
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296
    }
  }
  const next = prng(20_260_508)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T

  const MODES = ['strict', 'balanced', 'lenient', undefined, 'bogus', ''] as const

  it('approves exactly when the oracle says, and never beside what must hold it back', () => {
    let withComments = 0
    let clean = 0
    for (let n = 0; n < 6000; n++) {
      const counts: Counts = {
        minors: pick([0, 0, 1, 2, 5, 6, 9]),
        majors: pick([0, 0, 0, 0, 1, 2]),
        security: pick([0, 0, 0, 0, 1]),
        intent: pick([0, 0, 0, 0, 1]),
      }
      const over: Partial<ReviewVerdict> = {
        questions: pick([0, 0, 0, 1, 2]),
        dropped: pick([0, 0, 0, 2]),
        nits: pick([0, 0, 3]),
        lowered: pick([0, 0, 1]),
      }
      over.questionMinors = Math.min(over.questions ?? 0, pick([0, 0, 1, 2]))
      over.refutedTrace = Math.min(over.dropped ?? 0, pick([0, 0, 1, 2]))
      const carried = (counts.minors ?? 0) + over.questionMinors
      over.minorsCleared = Math.max(0, carried - pick([0, 0, 0, 1, 3]))
      const mode = pick(MODES)
      const refuted = pick(['lens', 'lens', 'all'] as const)
      const loweredHolds = pick([false, true, true, undefined])
      const approval = {
        ...(mode === undefined ? {} : { approvalMode: mode as unknown as 'strict' }),
        refutedHoldsApproval: refuted,
        ...(loweredHolds === undefined ? {} : { loweredHoldsApproval: loweredHolds }),
      }
      const d = decide(counts, approval, over)

      const { minors = 0, majors = 0, security = 0, intent = 0 } = counts
      const holdingDropped =
        (over.dropped ?? 0) - (refuted === 'lens' ? (over.refutedTrace ?? 0) : 0)
      const loweredHeld = (over.lowered ?? 0) > 0 && loweredHolds === true
      const minorQuestions = over.questionMinors ?? 0
      const quiet = (over.questions ?? 0) === minorQuestions && holdingDropped === 0 && !loweredHeld
      const effective = mode === undefined ? 'balanced' : mode
      const blocking = minors + majors + security + intent

      const answeredNo = over.minorsCleared === carried
      let expected: Decision['kind'] | 'approve-with-comments'
      if (blocking === 0 && minorQuestions === 0) expected = quiet ? 'approve' : 'comment'
      else if (
        quiet &&
        carried > 0 &&
        majors === 0 &&
        security === 0 &&
        intent === 0 &&
        (effective === 'lenient' || (effective === 'balanced' && answeredNo))
      ) {
        expected = 'approve-with-comments'
      } else expected = 'comment'

      const got =
        d.kind === 'approve' && d.reason === 'approved_with_comments'
          ? 'approve-with-comments'
          : d.kind
      assert.equal(got, expected, JSON.stringify({ counts, over, approval }))
      if (d.kind === 'approve' && carried > 0) {
        assert.equal(
          majors + security + intent,
          0,
          'an approval beside a major, security or intent finding',
        )
        assert.equal(
          over.questions,
          minorQuestions,
          'an approval beside a question that is not a minor',
        )
        assert.equal(holdingDropped, 0, 'an approval beside a dropped finding that holds')
        assert.ok(
          effective === 'balanced' || effective === 'lenient',
          `an approval in ${effective}`,
        )
        if (effective === 'balanced')
          assert.ok(answeredNo, 'an approval beside a minor that was not answered "no"')
      }
      if (got === 'approve-with-comments') withComments++
      if (got === 'approve') clean++
    }
    // the generator reaches both approvals, so the assertions above were not vacuous
    assert.ok(withComments > 200, `${withComments}`)
    assert.ok(clean > 200, `${clean}`)
  })
})
