// The publication policy where a repository posts: each outcome in both directions (a repository
// that says publish = "post", and one that says "draft" or nothing), every needs-you reason still
// drafting, team requests treated like direct ones, and unsure findings counted as questions.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { decidePublication } from '../../src/core/publication-policy.js'
import type { Decision, PolicyInput } from '../../src/core/publication-types.js'
import { openApproval } from '../approvalFixtures.js'

const HEAD = 'a'.repeat(40)

/** The parts of `blocking` for a verdict that does not care which kind they are: all of them majors. */
const asMajors = (blocking: number) => ({
  blocking,
  blockingMinors: 0,
  blockingMajors: blocking,
  blockingSecurity: 0,
  blockingIntent: 0,
})

const base = (publish: 'post' | 'draft' = 'draft'): PolicyInput => ({
  verdict: {
    gate: 'PASS',
    reasons: [],
    reviewedHead: HEAD,
    ...asMajors(0),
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
  optIn: { approve: false, repositoryId: null },
  labels: [],
  paused: false,
  files: [{ path: 'src/app.ts', oldPath: null, changedLines: ['+const a = 1'] }],
  preTrust: { hit: false, signals: [] },
  publish,
  approval: openApproval(HEAD),
})

type Change = (input: PolicyInput) => PolicyInput
const verdict =
  (over: Partial<PolicyInput['verdict']>): Change =>
  (i) => ({
    ...i,
    verdict: {
      ...i.verdict,
      ...over,
      ...(over.blocking !== undefined ? asMajors(over.blocking) : {}),
    },
  })
const facts =
  (over: Partial<PolicyInput['facts']>): Change =>
  (i) => ({ ...i, facts: { ...i.facts, ...over } })
const files =
  (list: PolicyInput['files']): Change =>
  (i) => ({ ...i, files: list })
const holdFiles: Change = (i) => ({
  ...i,
  approval: { ...i.approval, sensitiveFiles: 'hold', unusualFiles: 'hold' },
})
const both =
  (...changes: Change[]): Change =>
  (i) =>
    changes.reduce((acc, change) => change(acc), i)

const decide = (change: Change, publish?: 'post' | 'draft'): Decision =>
  decidePublication(change(base(publish)))

const MODES = ['post', 'draft', undefined] as const

describe('the outcomes, on a repository that posts and on one that drafts', () => {
  const rows: [string, Change, Decision, Decision][] = [
    [
      'a clean pass',
      verdict({}),
      { kind: 'comment', reason: 'no_blocking', notApproved: 'not_opted_in' },
      { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true },
    ],
    [
      'a pass with nits only',
      verdict({ nits: 2 }),
      { kind: 'comment', reason: 'no_blocking', notApproved: 'not_opted_in' },
      { kind: 'draft', reason: 'nits' },
    ],
    [
      'a pass whose only above-nit findings the verifier dropped (refuted): not posted, nothing blocks',
      verdict({ dropped: 2 }),
      { kind: 'comment', reason: 'no_blocking', notApproved: 'dropped' },
      { kind: 'draft', reason: 'dropped_findings' },
    ],
    [
      'a pass with an unsure finding the verifier could not disprove: a question',
      verdict({ questions: 2 }),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'dropped_findings' },
    ],
    [
      'a pass with a question and a refuted finding',
      verdict({ questions: 1, dropped: 1 }),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'dropped_findings' },
    ],
    [
      'a revise with a standing finding',
      verdict({ gate: 'REVISE', blocking: 1 }),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'gate_revise' },
    ],
    [
      'a revise with a standing finding, a question and nits',
      verdict({ gate: 'REVISE', blocking: 1, questions: 1, dropped: 1, nits: 3 }),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'gate_revise' },
    ],
    [
      'a revise with only a question',
      verdict({ gate: 'REVISE', questions: 1 }),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'gate_revise' },
    ],
    [
      'a revise with nothing above a nit to show stays a draft even where it posts',
      verdict({ gate: 'REVISE', nits: 1 }),
      { kind: 'draft', reason: 'gate_revise' },
      { kind: 'draft', reason: 'gate_revise' },
    ],
    [
      'a security-flavoured review is decided like any other (no hold)',
      both(
        verdict({ gate: 'REVISE', blocking: 2 }),
        files([{ path: 'src/auth.ts', oldPath: null, changedLines: ['+x'] }]),
      ),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'gate_revise' },
    ],
    [
      'a team-only request is treated like a direct one',
      both(facts({ requestedOnlyViaTeam: true }), verdict({ gate: 'REVISE', blocking: 1 })),
      { kind: 'comment', reason: 'findings' },
      { kind: 'draft', reason: 'gate_revise' },
    ],
    [
      'a clean pass from a team request',
      facts({ requestedOnlyViaTeam: true }),
      { kind: 'comment', reason: 'no_blocking', notApproved: 'not_opted_in' },
      { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true },
    ],
  ]
  for (const [name, change, posts, drafts] of rows) {
    it(name, () => {
      assert.deepEqual(decide(change, 'post'), posts)
      assert.deepEqual(decide(change, 'draft'), drafts)
      assert.deepEqual(decide(change, undefined), drafts, 'an absent setting is draft')
    })
  }

  it('a paused queue behaves exactly as a repository that says draft', () => {
    const paused: Change = (i) => ({ ...i, paused: true })
    for (const change of [
      verdict({}),
      verdict({ nits: 2 }),
      verdict({ questions: 1 }),
      verdict({ gate: 'REVISE', blocking: 1 }),
      both(verdict({ gate: 'REVISE', blocking: 1 }), facts({ fork: true })),
    ]) {
      assert.deepEqual(decide(both(change, paused), 'post'), decide(both(change, paused), 'draft'))
    }
    assert.equal(
      decide(both(verdict({ gate: 'REVISE', blocking: 1 }), paused), 'post').kind,
      'draft',
    )
    assert.equal(decide(verdict({ gate: 'REVISE', blocking: 1 }), 'post').kind, 'comment')
  })

  it('anything but the exact string post is a draft', () => {
    for (const odd of ['POST', 'true', '', 'posting', 1, true, null, {}]) {
      const input = { ...base(), publish: odd } as unknown as PolicyInput
      assert.equal(decidePublication(verdict({ nits: 1 })(input)).kind, 'draft', String(odd))
    }
  })

  it('approves only where the repository posts and opts in; a draft or an absent setting never approves', () => {
    for (const publish of MODES) {
      const i = both(verdict({}), (x) => ({
        ...x,
        optIn: { approve: true, repositoryId: '1001' },
      }))(base(publish))
      assert.equal(decidePublication(i).kind === 'approve', publish === 'post', String(publish))
    }
  })
})

describe('every needs-you reason still holds the same decision where the repository posts', () => {
  const found = verdict({ gate: 'REVISE', blocking: 1, questions: 1, dropped: 1, nits: 1 })
  const rows: [string, Change][] = [
    ['an untrusted author', both(found, facts({ authorAssociation: 'NONE' }))],
    ['a fork', both(found, facts({ fork: true }))],
    ['a fork with nothing to say', both(verdict({}), facts({ fork: true }))],
    ['teams that cannot be listed', both(found, facts({ teamsListable: false }))],
    ['a moved head', both(found, (i) => ({ ...i, currentHead: 'b'.repeat(40) }))],
    ['a pre-trust hit', both(found, (i) => ({ ...i, preTrust: { hit: true, signals: [] } }))],
    ['a diff too big', both(found, verdict({ tooBig: true }))],
    ['a forbidden tool call', both(found, verdict({ reasons: ['forbidden_tool_attempt'] }))],
    ['a gate that gave reasons', both(found, verdict({ reasons: ['coverage'] }))],
    ['a STOP', both(found, verdict({ gate: 'STOP' }))],
    ['a pass that reports blocking findings', verdict({ blocking: 1 })],
    ['a malformed verdict', both(found, verdict({ nits: -1 }))],
    ['no lens', both(found, verdict({ lensesRan: [] }))],
    ['no files', both(found, files([]))],
    [
      'a workflow file where sensitive_files is hold',
      both(
        found,
        holdFiles,
        files([{ path: '.github/workflows/ci.yml', oldPath: null, changedLines: ['+x'] }]),
      ),
    ],
    [
      'a file outside ordinary source where unusual_files is hold',
      both(
        found,
        holdFiles,
        files([{ path: 'assets/blob.bin', oldPath: null, changedLines: ['+x'] }]),
      ),
    ],
    ['an unknown author', both(found, facts({ authorLogin: null }))],
    [
      'malformed facts',
      both(found, (i) => ({ ...i, facts: { ...i.facts, fork: 'yes' } as never })),
    ],
    ['an unknown gate', both(found, verdict({ gate: 'MAYBE' }))],
    [
      'a repository that differs from the opt-in',
      both(found, (i) => ({ ...i, optIn: { approve: true, repositoryId: '999' } })),
    ],
    ['an unknown viewer', both(found, facts({ viewerLogin: null }))],
    ['the owner’s own pull request', both(found, facts({ authorLogin: 'owner' }))],
  ]
  for (const [name, change] of rows) {
    it(name, () => {
      const drafts = decide(change, 'draft')
      assert.ok(drafts.kind === 'needs-you' || drafts.kind === 'silent', `${name}: ${drafts.kind}`)
      assert.deepEqual(decide(change, 'post'), drafts)
    })
  }

  it('by default a workflow file or a file outside ordinary source is posted like any other pull request', () => {
    for (const path of ['.github/workflows/ci.yml', 'assets/blob.bin']) {
      const d = decide(both(found, files([{ path, oldPath: null, changedLines: ['+x'] }])), 'post')
      assert.deepEqual(d, { kind: 'comment', reason: 'findings' }, path)
    }
  })

  it('a fork with findings keeps its draft beside the notice when the rest would have been posted', () => {
    const d = decide(both(verdict({ gate: 'REVISE', blocking: 1 }), facts({ fork: true })), 'post')
    assert.equal(d.kind, 'needs-you')
    assert.equal(d.reason, 'fork')
    assert.equal(d.kind === 'needs-you' && d.draftAllowed, true)
  })
})
