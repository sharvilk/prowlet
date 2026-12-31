// When a review requests changes: only a REVISE whose verdict counts a finding that asks, on a repository that opted in by
// name and posts, with the owner's switch on, no request of PRowlet's own standing, and not paused. Every row of the
// decision table both ways, and every reason that hands a review to the owner still wins over a request.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { decideWithSwitch } from '../../src/core/publication-policy.js'
import type { ChangesInput, Decision, PolicyInput } from '../../src/core/publication-types.js'
import { openApproval } from '../approvalFixtures.js'

const HEAD = 'a'.repeat(40)
const CLEAN_SCAN = { hit: false, signals: [] }

const base = (): PolicyInput => ({
  verdict: {
    gate: 'REVISE',
    reasons: [],
    reviewedHead: HEAD,
    blocking: 2,
    blockingMinors: 0,
    blockingMajors: 2,
    blockingSecurity: 0,
    blockingIntent: 0,
    requesting: 1,
    requestable: 1,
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
  },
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
  preTrust: CLEAN_SCAN,
  publish: 'post',
  approval: openApproval(HEAD),
  changes: { enabled: true, ownerSwitch: true, standing: 'none' },
})

const decide = (over: Partial<PolicyInput> = {}, verdict: Partial<PolicyInput['verdict']> = {}) => {
  const b = base()
  return decideWithSwitch({ ...b, ...over, verdict: { ...b.verdict, ...verdict } }, true)
}
const withChanges = (changes: Partial<ChangesInput>) =>
  decide({ changes: { ...base().changes!, ...changes } })

const REQUEST: Decision = { kind: 'request-changes', reason: 'findings' }
const COMMENT: Decision = { kind: 'comment', reason: 'findings' }

describe('hidden characters in the added lines', () => {
  const HIDDEN = { places: [{ path: 'src/app.ts', line: 1, cp: 0xfeff }], more: 0 }

  it('never end in a request: the Comment, where the same review without them requests', () => {
    assert.deepEqual(decide(), REQUEST)
    assert.deepEqual(decide({ preTrust: { ...CLEAN_SCAN, hidden: HIDDEN } }), COMMENT)
  })

  it('leave a request that already stands as the Comment that says it stands', () => {
    assert.deepEqual(
      decide({
        preTrust: { ...CLEAN_SCAN, hidden: HIDDEN },
        changes: { ...base().changes!, standing: 'stands' },
      }),
      { kind: 'comment', reason: 'findings', requestStands: true },
    )
  })
})

describe('the decision table for a request for changes', () => {
  it('opted in, posting, the owner’s switch on, nothing standing, a finding that asks: it requests', () => {
    assert.deepEqual(decide(), REQUEST)
  })

  it('a request that already stands is not made again: a Comment that says so', () => {
    assert.deepEqual(withChanges({ standing: 'stands' }), {
      kind: 'comment',
      reason: 'findings',
      requestStands: true,
    })
  })

  it('with the owner’s switch off a standing request is still told, and no new one is made', () => {
    assert.deepEqual(withChanges({ ownerSwitch: false }), COMMENT)
    assert.deepEqual(withChanges({ ownerSwitch: false, standing: 'stands' }), {
      kind: 'comment',
      reason: 'findings',
      requestStands: true,
    })
  })

  it('a ledger that cannot be read, or a row still being written, claims nothing and requests nothing', () => {
    assert.deepEqual(withChanges({ standing: 'unknown' }), COMMENT)
    assert.deepEqual(
      decide({ changes: { enabled: true, ownerSwitch: true } as ChangesInput }),
      COMMENT,
    )
    assert.deepEqual(
      decide({
        changes: { enabled: true, ownerSwitch: true, standing: 'maybe' } as unknown as ChangesInput,
      }),
      COMMENT,
    )
  })

  it('a repository that did not opt in, or no input at all, gets the Comment of today', () => {
    assert.deepEqual(withChanges({ enabled: false }), COMMENT)
    assert.deepEqual(decide({ changes: undefined as unknown as ChangesInput }), COMMENT)
    assert.deepEqual(decide({ changes: null as unknown as ChangesInput }), COMMENT)
    // only an exact true counts, for either switch
    assert.deepEqual(
      decide({
        changes: { enabled: 'yes', ownerSwitch: true, standing: 'none' } as unknown as ChangesInput,
      }),
      COMMENT,
    )
    assert.deepEqual(
      decide({
        changes: { enabled: true, ownerSwitch: 1, standing: 'none' } as unknown as ChangesInput,
      }),
      COMMENT,
    )
  })

  it('a repository that does not post never requests: a draft', () => {
    assert.deepEqual(decide({ publish: 'draft' }), { kind: 'draft', reason: 'gate_revise' })
    assert.deepEqual(decide({ publish: 'anything' as unknown as 'post' }), {
      kind: 'draft',
      reason: 'gate_revise',
    })
  })

  it('a paused queue drafts: it does not request', () => {
    assert.deepEqual(decide({ paused: true }), { kind: 'draft', reason: 'gate_revise' })
  })

  it('nothing that asks (only minors and questions) is the decision of today', () => {
    assert.deepEqual(decide({}, { requesting: 0 }), COMMENT)
    assert.deepEqual(decide({}, { requesting: undefined as unknown as number }), COMMENT)
    assert.deepEqual(
      decide(
        {},
        { requesting: 0, blocking: 1, blockingMajors: 0, blockingMinors: 1, minorsCleared: 1 },
      ),
      { kind: 'approve', reason: 'approved_with_comments' },
    )
  })

  it('a verdict that counts more asking entries than blocking ones is malformed: it goes to the owner', () => {
    const d = decide({}, { requesting: 3 })
    assert.equal(d.kind, 'needs-you')
    assert.equal(d.reason, 'malformed_verdict')
  })

  it('a review that is not a REVISE never requests', () => {
    assert.notDeepEqual(
      decide({}, { gate: 'PASS', blocking: 0, blockingMajors: 0, requesting: 0 }),
      REQUEST,
    )
    assert.equal(decide({}, { gate: 'STOP' }).kind, 'needs-you')
  })

  it('a request is not an approval: sensitive files that bar an approval still get a request', () => {
    const files = [{ path: '.github/workflows/ci.yml', oldPath: null, changedLines: ['+on: push'] }]
    assert.deepEqual(decide({ files }), REQUEST)
    const hold = { ...base().approval, sensitiveFiles: 'hold' as const }
    assert.equal(decide({ files, approval: hold }).reason, 'sensitive_files')
  })
})

describe('every reason that hands a review to the owner still wins over a request', () => {
  const needsYou = (d: Decision, reason: string): void => {
    assert.equal(d.kind, 'needs-you', JSON.stringify(d))
    assert.equal(d.reason, reason)
  }

  it('its own pull request is silent', () => {
    assert.deepEqual(decide({ facts: { ...base().facts, authorLogin: 'Owner' } }), {
      kind: 'silent',
      reason: 'own_pull_request',
      noFindingsDue: false,
    })
  })

  it('a fork, an author who is not trusted, teams that cannot be listed: the owner, with a draft beside the notice', () => {
    for (const [facts, reason] of [
      [{ fork: true }, 'fork'],
      [{ authorAssociation: 'NONE' }, 'untrusted_author'],
      [{ teamsListable: false }, 'teams_not_listable'],
    ] as const) {
      const d = decide({ facts: { ...base().facts, ...facts } })
      needsYou(d, reason)
      assert.equal(d.kind === 'needs-you' ? d.draftAllowed : null, true, reason)
    }
  })

  it('a safety-scan hit, a moved head, a diff that is too big, a tool the review should not have used, reasons and a repository that changed', () => {
    needsYou(decide({ preTrust: { hit: true, signals: [] } }), 'pretrust_hit')
    needsYou(decide({ currentHead: 'b'.repeat(40) }), 'head_moved')
    needsYou(decide({}, { tooBig: true }), 'too_big')
    needsYou(decide({}, { reasons: ['forbidden_tool_attempt'] }), 'steered_tool_call')
    needsYou(decide({}, { reasons: ['coverage'] }), 'gate_reasons')
    needsYou(decide({ facts: { ...base().facts, repositoryId: '9' } }), 'repository_mismatch')
    needsYou(decide({}, { lensesRan: [] }), 'no_lenses')
    needsYou(decide({ files: [] }), 'files_unknown')
    needsYou(decide({}, { gate: 'MAYBE' }), 'unknown_gate')
  })

  it('files the repository hands to its owner', () => {
    const hold = {
      ...base().approval,
      sensitiveFiles: 'hold' as const,
      unusualFiles: 'hold' as const,
    }
    needsYou(
      decide({
        approval: hold,
        files: [{ path: '.github/workflows/a.yml', oldPath: null, changedLines: ['+x'] }],
      }),
      'sensitive_files',
    )
    needsYou(
      decide({
        approval: hold,
        files: [{ path: 'config/app.yml', oldPath: null, changedLines: ['+x'] }],
      }),
      'files_not_ordinary',
    )
  })
})
