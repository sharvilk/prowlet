// The publish step where a repository approves, through the real entry point with a scripted GitHub and a
// recording writer. The switch in code is the real constant, on; only the off tests override it. Each gate is shown both ways, at the decision and again between the decision and the write.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES, publicNotApprovedSentence } from '../../src/core/approvalGates.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import { markerFor } from '../../src/core/marker.js'
import { NOT_POSTED_SUMMARIES } from '../../src/core/publisher.js'
import type { PublishStepResult } from '../../src/core/publishStep.js'
import { clearState } from '../approvalFixtures.js'
import {
  HEAD,
  NOT_ORDINARY_DIFF,
  WORKFLOW_DIFF,
  blocker,
  build,
  major,
  nit,
  outcomeOf,
} from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { OWNER, TEAM_CORE } from '../fixtures/github.js'
import { parseWatchConfig, resolveRepo } from '../../src/core/watch-scope.js'
import { WRITTEN_UP_TO_BETA_25 } from '../../src/core/reviewLines.js'
import { CHECKS_RUNNING_CLAUSE } from '../../src/core/prState.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'

/** A repository that approves, with the real switch in code (on). */
const APPROVE: Setup = { publish: 'post', approve: true }

type Rig = ReturnType<typeof build>

/** The sentence of a posted Comment's lead that says why it is not an approval. */
const reasonLine = (because: string): string =>
  because === CHECKS_RUNNING_CLAUSE
    ? `Not approved yet: ${because}. If they pass and nothing else has changed, an approval follows.`
    : `Not approved: ${because}.`

/** What the lead says when one of the two changed files was read only in the diff. */
const UNREAD_LEAD =
  '1 of 2 files was read in full, the other one only in the diff, so this is not approved.'

/** Nothing was approved: the review went out as a Comment, and the Comment says why. */
async function assertCommentInstead(
  t: Rig,
  because: string,
  exact?: string,
): Promise<PublishStepResult> {
  const step = await t.step()
  assert.deepEqual(t.w.approved(), [], 'no approval')
  assert.equal(t.w.commented().length, 1, 'a Comment was posted instead')
  const body = t.w.commented()[0]?.body ?? ''
  assert.ok(body.includes(reasonLine(because)), body)
  assert.equal(step.notification?.kind, 'posted')
  if (exact !== undefined)
    assert.equal(step.notification?.summary, `Not approved because: ${exact}.`)
  assert.equal(step.outcome?.kind, 'posted')
  return step
}

describe('an approval', () => {
  it('is one request with the head’s marker, announced as approved, recorded as the outcome, after its record', async () => {
    const t = build({ ...APPROVE, outcome: outcomeOf({ kept: [nit()] }) })
    t.w.approveWith(() => {
      t.logs.push('posted')
      return { ok: true, reviewId: 4242 }
    })
    const step = await t.step()
    assert.deepEqual(t.logs, ['logged', 'posted'], 'the record is written before the post')
    assert.equal(t.w.approved().length, 1)
    assert.deepEqual([t.w.created(), t.w.commented()], [[], []])
    const sent = t.w.approved()[0]
    assert.equal(sent?.commitId, HEAD)
    assert.equal(sent?.repo, 'acme/api')
    assert.equal(sent?.number, 1)
    assert.ok(sent?.body.startsWith(`${titleLine(APPROVED_TITLE)}\n\nLooks good. `), sent?.body)
    assert.ok(sent?.body.trimEnd().endsWith(markerFor(HEAD) ?? '?'), 'the marker is last')
    assert.ok(sent?.body.includes('<summary>1 nit</summary>'), sent?.body)
    assert.equal(step.notification?.kind, 'approved')
    assert.equal(step.notification?.reviewId, '4242')
    assert.deepEqual(step.notification?.counts, { nit: 1 })
    assert.deepEqual(step.outcome, {
      kind: 'approved',
      reviewId: 4242,
      postedHead: HEAD,
      repositoryId: '5001',
    })
    assert.equal(step.note, 'approved')
  })

  it('is made for a clean pass with no findings at all', async () => {
    const t = build(APPROVE)
    const step = await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.equal(step.outcome?.kind, 'approved')
  })

  it('is made for a request that came only through a team, with the team line in the body', async () => {
    const t = build({
      ...APPROVE,
      via: 'team',
      pull: { head: HEAD, users: [], teams: [TEAM_CORE] },
      // the team is named in the folded part, which only the full footer writes
      footerStyle: 'full',
    })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.match(t.w.approved()[0]?.body ?? '', /\nAsked for: the .* team\.\n/)
  })

  it('is made with the real switch in code, no override, for the best possible input', async () => {
    const t = build({ publish: 'post', approve: true })
    const step = await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.equal(t.logs.length, 1)
    assert.equal(step.outcome?.kind, 'approved')
  })

  it('with the switch in code overridden off, the Comment says approving is not switched on', async () => {
    const t = build({ ...APPROVE, approvalSwitch: false })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.logs.length, 0, 'no record was written either')
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine(publicNotApprovedSentence('switch_off', []))), body)
    assert.equal(step.outcome?.kind, 'posted')
  })

  it('tells the owner the exact reason in the notification while the Comment words it neutrally', async () => {
    const t = build({ ...APPROVE, ownerSwitch: false })
    const step = await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine(publicNotApprovedSentence('owner_switch_off', []))), body)
    assert.ok(!body.includes(NOT_APPROVED_SENTENCES.owner_switch_off), body)
    assert.ok(!body.includes('prowlet approvals'), body)
    assert.equal(step.notification?.kind, 'posted')
    assert.equal(
      step.notification?.summary,
      `Not approved because: ${NOT_APPROVED_SENTENCES.owner_switch_off}.`,
    )
  })

  it('is never made with the code switch explicitly off', async () => {
    const t = build({ ...APPROVE, approvalSwitch: false })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.commented().length, 1)
  })

  it('a dry run records that it would approve and writes nothing', async () => {
    const t = build({ ...APPROVE, dry: true })
    const step = await t.step()
    assert.equal(t.built.writers, 0)
    assert.equal(t.logs.length, 0)
    assert.equal(step.notification?.kind, 'approved')
    assert.equal(step.notification?.dry, true)
    assert.equal(step.outcome, undefined)
    assert.match(step.note, /^would approve/)
  })
})

describe('the decision: each gate on its own, the Comment says which', () => {
  const rows: [string, Setup, string][] = [
    [
      'the owner turned approvals off',
      { ownerSwitch: false },
      publicNotApprovedSentence('owner_switch_off', []),
    ],
    [
      'the repository does not opt in',
      { approve: false },
      publicNotApprovedSentence('not_opted_in', []),
    ],
    [
      'the pull request now targets another base branch',
      { prState: clearState(HEAD, { baseRef: 'release' }) },
      NOT_APPROVED_SENTENCES.base_moved,
    ],
    [
      'the no-approve label',
      { pull: { head: HEAD, labels: ['No-AI-Approve'] } },
      NOT_APPROVED_SENTENCES.label,
    ],
    [
      'a merge conflict',
      { prState: clearState(HEAD, { conflicts: 'conflicting' }) },
      'the pull request has a merge conflict',
    ],
    [
      'failing checks',
      { prState: clearState(HEAD, { checks: 'failing' }) },
      'the checks have not passed',
    ],
    [
      'pending checks',
      { prState: clearState(HEAD, { checks: 'pending' }) },
      'the checks are still running',
    ],
    [
      'a required check that has not reported',
      { prState: clearState(HEAD, { checks: 'not_reported' }) },
      'a required check has not reported',
    ],
    [
      'unreadable checks',
      { prState: clearState(HEAD, { checks: 'unreadable' }) },
      'approving is left to the reviewer',
    ],
    [
      'behind a base that needs an up-to-date branch',
      { prState: clearState(HEAD, { behind: true, requiresUpToDate: 'yes' }) },
      'the branch is behind its base',
    ],
    [
      'behind with the requirement unknown',
      { prState: clearState(HEAD, { behind: 'unknown', requiresUpToDate: 'unknown' }) },
      'approving is left to the reviewer',
    ],
    [
      'a merge gate',
      { prState: clearState(HEAD, { checks: 'unknown', mergeGates: true }) },
      'approving is left to the reviewer',
    ],
    ['an unreadable state', { prState: 'throws' }, 'approving is left to the reviewer'],
    [
      'a base that keeps approvals after a push, not accepted',
      { prState: clearState(HEAD, { staleApprovalRule: 'off' }) },
      publicNotApprovedSentence('stale_rule', []),
    ],
    [
      'a stale-approval rule that cannot be read, not accepted',
      { prState: clearState(HEAD, { staleApprovalRule: 'unreadable' }) },
      publicNotApprovedSentence('stale_rule', []),
    ],
  ]
  for (const [name, change, because] of rows) {
    it(`${name}: no approval`, async () => {
      const t = build({ ...APPROVE, ...change })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.logs.length, 0)
      const posted = t.w.commented()[0]?.body ?? ''
      assert.ok(posted.includes(reasonLine(because)), posted)
      assert.equal(
        step.notification?.kind === 'posted' || step.notification?.kind === 'needs_you',
        true,
      )
    })
  }

  it('an opt-in that is off gives its own sentence, and the same row with the switch in code overridden off says it is not switched on', async () => {
    const on = build({ ...APPROVE, approve: false })
    await on.step()
    assert.ok(
      (on.w.commented()[0]?.body ?? '').includes(publicNotApprovedSentence('not_opted_in', [])),
    )
    const off = build({ publish: 'post', approve: false, approvalSwitch: false })
    await off.step()
    assert.ok(
      (off.w.commented()[0]?.body ?? '').includes(publicNotApprovedSentence('switch_off', [])),
    )
  })

  it('a repository with no pinned id is never approved: it goes to the owner', async () => {
    const t = build({ ...APPROVE, pin: null })
    const step = await t.step()
    assert.deepEqual([t.w.approved(), t.w.commented()], [[], []])
    assert.equal(t.logs.length, 0)
    assert.equal(step.notification?.kind, 'needs_you')
  })

  it('an accepted stale-approval rule lets an approval through, and only that', async () => {
    const off = clearState(HEAD, { staleApprovalRule: 'off' })
    const t = build({ ...APPROVE, prState: off, acceptStale: true })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    const failing = build({
      ...APPROVE,
      prState: clearState(HEAD, { staleApprovalRule: 'off', checks: 'failing' }),
      acceptStale: true,
    })
    await failing.step()
    assert.deepEqual(failing.w.approved(), [])
  })

  it('a repository entry with no accept_stale_approval key holds on a branch that keeps approvals', async () => {
    const parsed = parseWatchConfig({ repos: { 'acme/api': { approve: true, publish: 'post' } } })
    assert.ok(parsed.ok)
    const { settings } = resolveRepo(parsed.config, 'acme/api')
    const t = build({
      ...APPROVE,
      prState: clearState(HEAD, { staleApprovalRule: 'off' }),
      acceptStale: settings.acceptStaleApproval,
    })
    await assertCommentInstead(t, "approval is held by the reviewer's settings")
    const accepted = parseWatchConfig({
      repos: { 'acme/api': { approve: true, publish: 'post', accept_stale_approval: true } },
    })
    assert.ok(accepted.ok)
    const yes = build({
      ...APPROVE,
      prState: clearState(HEAD, { staleApprovalRule: 'off' }),
      acceptStale: resolveRepo(accepted.config, 'acme/api').settings.acceptStaleApproval,
    })
    await yes.step()
    assert.equal(yes.w.approved().length, 1)
  })

  it('behind is a note only on a base that does not need an up-to-date branch', async () => {
    const t = build({
      ...APPROVE,
      prState: clearState(HEAD, { behind: true, requiresUpToDate: 'no' }),
    })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('checks that none is required are fine', async () => {
    const t = build({ ...APPROVE, prState: clearState(HEAD, { checks: 'none_required' }) })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('a pause at the decision drafts: it never posts, so it never approves', async () => {
    const t = build({ ...APPROVE, paused: true })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.deepEqual(t.w.commented(), [])
  })

  it('a repository that drafts never approves, whatever else is set', async () => {
    const t = build({ ...APPROVE, publish: 'draft' })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.deepEqual(t.w.commented(), [])
  })

  it('a blocking finding or a question is a Comment with the findings, never an approval', async () => {
    for (const outcome of [
      outcomeOf({ kept: [blocker()] }),
      outcomeOf({ disputed: [major('q')] }),
      outcomeOf({ agreed: [major('q')] }),
      outcomeOf({ unexamined: [major('q')] }),
    ]) {
      const t = build({ ...APPROVE, outcome })
      await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
    }
  })

  it('a stale-approval rule the repository has not accepted is neutral in public, with no note about it, and exact for the owner', async () => {
    const t = build({ ...APPROVE, prState: clearState(HEAD, { staleApprovalRule: 'off' }) })
    const step = await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine("approval is held by the reviewer's settings")), body)
    assert.ok(!/dismiss/i.test(body), body)
    assert.equal(
      step.notification?.summary,
      `Not approved because: ${NOT_APPROVED_SENTENCES.stale_rule}.`,
    )
    const drafted = build({
      publish: 'draft',
      approve: true,
      prState: clearState(HEAD, { staleApprovalRule: 'off' }),
      outcome: outcomeOf({ kept: [blocker()] }),
    })
    await drafted.step()
    const fixing = drafted.w.created()[0]?.body ?? ''
    assert.match(fixing, /\*\*🔴 Fix before merging\*\*/)
    assert.doesNotMatch(
      fixing,
      /approv/i,
      'with something to fix first, nothing waits on an approval',
    )
    // with nothing to fix first, the owner's draft says it
    const waiting = build({
      publish: 'draft',
      approve: true,
      prState: clearState(HEAD, { staleApprovalRule: 'off' }),
      outcome: outcomeOf({ dropped: [major('d')] }),
    })
    await waiting.step()
    const said = waiting.w.created()[0]?.body ?? ''
    assert.ok(said.includes('does not dismiss approvals'), said)
  })

  it('a state that could not be read is a limit: neutral in public, exact for the owner', async () => {
    const t = build({ ...APPROVE, prState: 'throws' })
    const step = await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine('approving is left to the reviewer')), body)
    assert.ok(!body.includes('could not be read'), body)
    assert.equal(
      step.notification?.summary,
      "Not approved because: the pull request's state could not be read.",
    )
  })

  it('a state read at another head is the unread note: the headline is about the pull request, the limit is one neutral bullet', async () => {
    const t = build({ ...APPROVE, prState: clearState('d'.repeat(40)) })
    await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine(NOT_APPROVED_SENTENCES.head_moved)), body)
    assert.equal(body.split('\n\nApproving is left to the reviewer.\n\n').length, 2, body)
    assert.ok(!body.includes('could not be read'), body)
  })

  it('a state hold tells the owner the specific clause in the notification', async () => {
    const t = build({ ...APPROVE, prState: clearState(HEAD, { checks: 'failing' }) })
    const step = await t.step()
    assert.equal(step.notification?.summary, 'Not approved because: the checks have not passed.')
  })

  it('a required check that has not reported is told as that, to the author and to the owner, never as running', async () => {
    const t = build({ ...APPROVE, prState: clearState(HEAD, { checks: 'not_reported' }) })
    const step = await t.step()
    assert.equal(
      step.notification?.summary,
      'Not approved because: a required check has not reported.',
    )
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine('a required check has not reported')), body)
    assert.equal(body.split('a required check has not reported').length, 2, 'said once')
    assert.ok(!body.includes('still running'), body)
  })

  it('a finding the verifier dropped is not approved over, and the owner is told the exact reason', async () => {
    const t = build({ ...APPROVE, outcome: outcomeOf({ dropped: [major('d')] }) })
    const dropped = await t.step()
    assert.equal(
      dropped.notification?.summary,
      `Not approved because: ${NOT_APPROVED_SENTENCES.dropped}.`,
    )
    assert.deepEqual(t.w.approved(), [])
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(body.includes(reasonLine(publicNotApprovedSentence('dropped', []))), body)
  })

  describe('a change with a sensitive file', () => {
    const sensitive = (over: Setup = {}): Setup => ({
      ...APPROVE,
      outcome: { ...outcomeOf(), diff: WORKFLOW_DIFF },
      ...over,
    })

    it('is posted as the short Comment and never approved, the author told neutrally and the owner which kind', async () => {
      const t = build(sensitive())
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.deepEqual(t.w.created(), [])
      assert.equal(t.w.commented().length, 1)
      const body = t.w.commented()[0]?.body ?? ''
      assert.ok(body.includes(reasonLine(publicNotApprovedSentence('sensitive_files', []))), body)
      assert.ok(body.includes('approving is left to the reviewer'), body)
      assert.ok(!body.includes('always need your own approval'), body)
      assert.equal(step.notification?.kind, 'posted')
      assert.equal(
        step.notification?.summary,
        `Not approved because: ${NOT_APPROVED_SENTENCES.sensitive_files} (this change touches a CI workflow).`,
      )
      assert.equal(step.outcome?.kind, 'posted')
    })

    it('names the kind of file it touched: a dependency manifest', async () => {
      const diff = WORKFLOW_DIFF.replaceAll('.github/workflows/ci.yml', 'package.json')
      const step = await build(sensitive({ outcome: { ...outcomeOf(), diff } })).step()
      assert.match(
        step.notification?.summary ?? '',
        /\(this change touches a dependency manifest\)\.$/,
      )
    })

    it('an IAM boundary policy with a clean review and only nits is posted and never approved, naming an access policy', async () => {
      const diff = WORKFLOW_DIFF.replaceAll(
        '.github/workflows/ci.yml',
        'policies/prod/boundary/x.json',
      )
      const t = build(sensitive({ outcome: outcomeOf({ kept: [nit()], diff }) }))
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
      assert.equal(step.notification?.kind, 'posted')
      assert.match(
        step.notification?.summary ?? '',
        /\(this change touches an access policy \(who may do what\)\)\.$/,
      )
      assert.ok(!(t.w.commented()[0]?.body ?? '').includes('access policy'))
    })

    it('an added IAM statement in a file no path rule matches is posted and never approved, naming an access policy', async () => {
      const diff = [
        'diff --git a/config/app.json b/config/app.json',
        'index 111..222 100644',
        '--- a/config/app.json',
        '+++ b/config/app.json',
        '@@ -1,2 +1,5 @@',
        ' {',
        '+  "Effect": "Allow",',
        '+  "Action": "s3:*",',
        '+  "Resource": "*",',
        ' }',
        '',
      ].join('\n')
      const t = build(sensitive({ outcome: outcomeOf({ kept: [nit()], diff }) }))
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
      assert.match(
        step.notification?.summary ?? '',
        /\(this change touches an access policy \(who may do what\)\)\.$/,
      )
    })

    it('with findings posts the Comment with its findings', async () => {
      const t = build(sensitive({ outcome: outcomeOf({ kept: [blocker()], diff: WORKFLOW_DIFF }) }))
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
      assert.equal(step.notification?.kind, 'posted')
      assert.doesNotMatch(
        t.w.commented()[0]?.body ?? '',
        /Nothing to fix|nothing in them has to change/,
      )
    })

    it('leaves no approval hold, even where the state alone would have held an approval', async () => {
      const t = build(sensitive({ prState: clearState(HEAD, { checks: 'pending' }) }))
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(step.outcome?.holdsApproval, undefined)
    })

    it('never approves with every gate open, whatever the other settings say', async () => {
      for (const setting of [undefined, 'post', 'hold'] as const) {
        for (const lowered of [undefined, false, true]) {
          const t = build(
            sensitive({
              ...(setting === undefined ? {} : { sensitiveFiles: setting }),
              ...(lowered === undefined ? {} : { loweredHoldsApproval: lowered }),
              acceptStale: true,
              holdForOthers: false,
              requireFullRead: false,
            }),
          )
          await t.step()
          assert.deepEqual(t.w.approved(), [], `${setting} ${lowered}`)
          assert.equal(t.logs.length, 0)
        }
      }
    })

    it('under sensitive_files = "hold" goes to the owner as before: a private notice, nothing posted', async () => {
      const t = build(sensitive({ sensitiveFiles: 'hold' }))
      const step = await t.step()
      assert.deepEqual([t.w.approved(), t.w.commented()], [[], []])
      assert.equal(step.notification?.kind, 'needs_you')
      assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.sensitive_files)
    })
  })

  describe('a change to a file that is neither source nor docs', () => {
    const unusual = (over: Setup = {}): Setup => ({
      ...APPROVE,
      outcome: { ...outcomeOf(), diff: NOT_ORDINARY_DIFF },
      ...over,
    })

    it('is approved when nothing else holds', async () => {
      const t = build(unusual())
      await t.step()
      assert.equal(t.w.approved().length, 1)
    })

    it('with findings is posted as a Comment', async () => {
      const t = build(
        unusual({ outcome: outcomeOf({ kept: [blocker()], diff: NOT_ORDINARY_DIFF }) }),
      )
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
      assert.equal(step.notification?.kind, 'posted')
    })

    it('under unusual_files = "hold" is not approved and goes to the owner', async () => {
      const t = build(unusual({ unusualFiles: 'hold' }))
      const step = await t.step()
      assert.deepEqual([t.w.approved(), t.w.commented()], [[], []])
      assert.equal(step.notification?.kind, 'needs_you')
      assert.equal(
        step.notification?.summary,
        'The change touches a `.yml` file, and PRowlet does not list that extension as source or documentation, so it needs your own review.',
      )
    })
  })

  it('a Comment held back by the state alone leaves a hold for the head-move pass; any other reason does not', async () => {
    const state = build({ ...APPROVE, prState: clearState(HEAD, { checks: 'pending' }) })
    const held = await state.step()
    assert.equal(held.outcome?.holdsApproval, true)
    assert.equal(held.outcome?.kind, 'posted')
    for (const other of [
      { ownerSwitch: false },
      { pull: { head: HEAD, labels: ['no-ai-approve'] } },
      { prState: clearState(HEAD, { staleApprovalRule: 'off' }) },
    ] satisfies Setup[]) {
      const t = build({ ...APPROVE, ...other })
      const step = await t.step()
      assert.equal(step.outcome?.holdsApproval, undefined, JSON.stringify(other))
    }
  })

  it('a state held back is listed once as the reason in a posted Comment, with only the blocking notes', async () => {
    const t = build({ ...APPROVE, prState: clearState(HEAD, { checks: 'failing' }) })
    await assertCommentInstead(t, 'the checks have not passed')
    const body = t.w.commented()[0]?.body ?? ''
    assert.equal(body.split('the checks have not passed').length, 2, 'the reason, once')
    assert.doesNotMatch(body, /Not approvable until the checks pass/, 'its note is not said again')
  })
})

describe('between the decision and the write, every gate is read again', () => {
  const rows: [string, Setup][] = [
    ['the owner turns approvals off', { ownerSwitchLater: false }],
    ['the owner’s switch cannot be read', { ownerSwitchLater: 'throws' }],
    ['the repository’s pinned id changed', { pinLater: '9' }],
    ['the pinned id is gone', { pinLater: null }],
    ['the pinned id cannot be read', { pinLater: 'throws' }],
    ['PRowlet is paused', { pausedLater: true }],
    ['the pause cannot be read', { pausedLater: 'throws' }],
    ['approve is taken out of config.toml', { approveLater: false }],
    ['publish is changed to draft in config.toml', { publishLater: 'draft' }],
    ['config.toml cannot be read', { publishLater: null }],
    [
      'a skip label is added to config.toml',
      {
        skipLabelsLater: ['no-ai-review', 'acme-bug'],
        after: { head: HEAD, labels: ['acme-bug'] },
      },
    ],
    ['the author is skipped in config.toml', { skipAuthorsLater: ['sam-author'] }],
    ['the no-ai-approve label is added', { after: { head: HEAD, labels: ['no-ai-approve'] } }],
    ['a conflict appears', { prStateLater: clearState(HEAD, { conflicts: 'conflicting' }) }],
    ['the checks start failing', { prStateLater: clearState(HEAD, { checks: 'failing' }) }],
    ['the checks start running again', { prStateLater: clearState(HEAD, { checks: 'pending' }) }],
    [
      'a required workflow has failed',
      {
        prStateLater: clearState(HEAD, {
          requiredWorkflow: { why: 'not_passed', name: 'guard.yml' },
        }),
      },
    ],
    ['the state cannot be read', { prStateLater: 'throws' }],
    [
      'the base branch stops dismissing stale approvals',
      { prStateLater: clearState(HEAD, { staleApprovalRule: 'off' }) },
    ],
    [
      'the acknowledgement is taken out',
      {
        acceptStale: true,
        prState: clearState(HEAD, { staleApprovalRule: 'off' }),
        acceptStaleLater: false,
      },
    ],
  ]
  for (const [name, change] of rows) {
    it(`${name}: no approval, and the review still goes out as the Comment its own last look allows`, async () => {
      const t = build({ ...APPROVE, ...change })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [], 'no approval')
      assert.equal(t.logs.length, 0, 'no record of an approval that was never written')
      const wrote = t.w.commented().length + t.w.created().length
      assert.equal(wrote, 1, 'exactly one review, a Comment or a private draft')
      assert.equal(step.notification !== undefined, true)
    })
  }

  it('the full-read guard is read again at the last look: decided with it off, files unread, then on: a Comment, no approval, no record', async () => {
    const unread = outcomeOf({ read: ['src/a.ts'] })
    const stillOff = build({
      ...APPROVE,
      requireFullRead: false,
      requireFullReadLater: false,
      outcome: unread,
    })
    await stillOff.step()
    assert.equal(stillOff.w.approved().length, 1, 'with the guard off at both looks it approves')
    const back = build({ ...APPROVE, requireFullRead: false, outcome: unread })
    await back.step()
    assert.deepEqual(back.w.approved(), [], 'no approval')
    assert.ok(back.w.commented()[0]?.body.includes(UNREAD_LEAD), back.w.commented()[0]?.body)
    assert.equal(back.logs.length, 0, 'no record of an approval that was never written')
  })

  it('a lowered nit is one more nit by default and with lowered_holds_approval off, and holds the approval with it on', async () => {
    const lowered = outcomeOf({ lowered: [major()] })
    const byDefault = build({ ...APPROVE, outcome: lowered })
    await byDefault.step()
    assert.equal(byDefault.w.approved().length, 1)
    const holding = build({ ...APPROVE, loweredHoldsApproval: true, outcome: lowered })
    await assertCommentInstead(holding, 'approving is left to the reviewer')
    assert.equal(holding.logs.length, 0)
    const off = build({ ...APPROVE, loweredHoldsApproval: false, outcome: lowered })
    await off.step()
    assert.equal(off.w.approved().length, 1)
  })

  it('where the Comment’s own look still allows it, the Comment is posted and says why it is not an approval', async () => {
    const t = build({ ...APPROVE, ownerSwitchLater: false })
    await assertCommentInstead(
      t,
      "approval is held by the reviewer's settings",
      NOT_APPROVED_SENTENCES.owner_switch_off,
    )
    const label = build({ ...APPROVE, after: { head: HEAD, labels: ['no-ai-approve'] } })
    await assertCommentInstead(label, NOT_APPROVED_SENTENCES.label)
    const state = build({
      ...APPROVE,
      prStateLater: clearState(HEAD, { conflicts: 'conflicting' }),
    })
    await assertCommentInstead(
      state,
      'the pull request has a merge conflict',
      'the pull request has a merge conflict',
    )
  })

  it('where the Comment’s own look says no too, the review stays a private draft', async () => {
    const t = build({ ...APPROVE, pausedLater: true })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.deepEqual(t.w.commented(), [])
    assert.equal(t.w.created().length, 1)
    assert.equal(step.notification?.summary, NOT_POSTED_SUMMARIES.paused)
    assert.equal(step.outcome?.kind, 'needs_you')
    const draft = build({ ...APPROVE, publishLater: 'draft' })
    await draft.step()
    assert.deepEqual(draft.w.commented(), [])
    assert.equal(draft.w.created().length, 1)
  })

  it('a head that moved is never approved: nothing is written', async () => {
    const t = build({ ...APPROVE, after: { head: 'd'.repeat(40) } })
    const step = await t.step()
    assert.deepEqual([t.w.approved(), t.w.commented(), t.w.created()], [[], [], []])
    assert.equal(t.logs.length, 0)
    assert.match(step.note, /the pull request changed during the review/)
  })

  it('a pull request closed, or turned into a draft, meanwhile is not approved', async () => {
    for (const after of [
      { head: HEAD, state: 'closed' as const },
      { head: HEAD, draft: true },
    ]) {
      const t = build({ ...APPROVE, after })
      await t.step()
      assert.deepEqual([t.w.approved(), t.w.commented(), t.w.created()], [[], [], []])
    }
  })

  it('the repository id of the pull request has to be the pinned one', async () => {
    const t = build({ ...APPROVE, after: { head: HEAD, repoId: 9999 } })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
  })

  it('a pending review of the owner’s own holds everything back: no approval, no record', async () => {
    const t = build({
      ...APPROVE,
      reviews: [{ id: 77, state: 'PENDING', user: { login: OWNER }, body: 'notes' }],
    })
    await t.step()
    assert.deepEqual([t.w.approved(), t.w.commented(), t.w.created()], [[], [], []])
    assert.equal(t.logs.length, 0)
  })
})

describe('the base branch and a lost approval', () => {
  it('a base branch that changed between the decision and the write is no approval, and the Comment says so', async () => {
    const t = build({ ...APPROVE, prStateLater: clearState(HEAD, { baseRef: 'release' }) })
    await assertCommentInstead(t, NOT_APPROVED_SENTENCES.base_moved)
    assert.equal(t.logs.length, 0)
  })

  it('an approval that may have been posted leaves a draft and an unconfirmed approval for the head-move pass', async () => {
    const lost = build(APPROVE)
    lost.w.approveWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    const step = await lost.step()
    assert.equal(lost.w.created().length, 1, 'the review is kept as a private draft')
    assert.deepEqual(lost.w.commented(), [])
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.notification?.reviewId, '4242')
    assert.match(step.notification?.summary ?? '', /may have been posted/)
    assert.deepEqual(step.outcome, {
      kind: 'needs_you',
      reviewId: 4242,
      postedHead: HEAD,
      repositoryId: '5001',
      unconfirmedApproval: true,
    })
    assert.equal(lost.w.approved().length, 1, 'no second attempt')
  })

  it('an approval that surely made no review leaves the draft and nothing to reconcile', async () => {
    const refused = build(APPROVE)
    refused.w.approveWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    const step = await refused.step()
    assert.equal(refused.w.created().length, 1)
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.notification?.reviewId, '4242')
    assert.match(step.notification?.summary ?? '', /stays a private draft/)
    assert.deepEqual(step.outcome, {
      kind: 'needs_you',
      reviewId: 4242,
      postedHead: HEAD,
      repositoryId: '5001',
    })
  })

  it('an approval that may be there is never said to have failed in the history', async () => {
    const t = build(APPROVE)
    t.w.approveWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    assert.equal(
      (await t.step()).note,
      'private draft left for you; the approval may be on the pull request too, so check it: GitHub could not be reached',
    )
  })

  it('when even the draft cannot be written the notice says the approval may have been posted, and the outcome is unconfirmed', async () => {
    const t = build(APPROVE)
    t.w.approveWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    t.w.createWith(() => ({ ok: false, kind: 'server', message: 'x' }))
    const step = await t.step()
    assert.match(step.notification?.summary ?? '', /may have been posted/)
    assert.equal(step.outcome?.unconfirmedApproval, true)
  })

  it('the Comment and the approval share one read of the pause and the configuration', async () => {
    let pauseReads = 0
    let settingsReads = 0
    const t = build({ ...APPROVE, prStateLater: clearState(HEAD, { checks: 'failing' }) })
    const { pausedNow, readPostSettings } = t.input
    t.input.pausedNow = () => {
      pauseReads++
      return pausedNow()
    }
    t.input.readPostSettings = () => {
      settingsReads++
      return readPostSettings()
    }
    await t.step()
    assert.equal(t.w.commented().length, 1, 'the held-back approval went out as a Comment')
    assert.deepEqual([pauseReads, settingsReads], [1, 1])
  })
})

describe('the approval record, written before the approval', () => {
  it('a record that cannot be written means no approval: the Comment goes out instead', async () => {
    const t = build({ ...APPROVE, logged: 'throws' })
    await assertCommentInstead(
      t,
      'approving is left to the reviewer',
      NOT_APPROVED_SENTENCES.not_logged,
    )
  })

  it('a head that already has a record is never approved again, and a lost answer is only looked for', async () => {
    const t = build({ ...APPROVE, logged: 'already' })
    const step = await t.step()
    assert.deepEqual([t.w.approved(), t.w.commented(), t.w.created()], [[], [], []])
    assert.equal(step.notification?.kind, 'needs_you')
    assert.match(step.notification?.summary ?? '', /will not approve again/)
  })

  it('a crash after the record and the post: the next try finds the approval and records it, without a second one', async () => {
    const approved = {
      id: 91,
      state: 'APPROVED',
      user: { login: OWNER },
      body: `Approved by PRowlet: no blocking findings.\n\n${markerFor(HEAD)}`,
    }
    const t = build({ ...APPROVE, logged: 'already', reviews: [approved] })
    const step = await t.step()
    assert.deepEqual([t.w.approved(), t.w.commented(), t.w.created()], [[], [], []])
    assert.equal(step.outcome?.kind, 'approved')
    assert.equal(step.outcome?.reviewId, 91)
    assert.equal(step.notification?.kind, 'approved')
  })

  it('a crash after the record, a post that was lost: the second try does not approve either', async () => {
    // first try: the record is written, the post fails in a way that may have succeeded, and nothing is found
    const first = build({ ...APPROVE })
    first.w.approveWith(() => ({ ok: false, kind: 'network', message: 'x' }))
    const lost = await first.step()
    assert.equal(first.w.approved().length, 1)
    assert.equal(lost.notification?.kind, 'needs_you')
    assert.match(lost.notification?.summary ?? '', /may have been posted/)
    // second try: the record exists
    const second = build({ ...APPROVE, logged: 'already' })
    const again = await second.step()
    assert.deepEqual(second.w.approved(), [])
    // nothing is found, so the outcome is unconfirmed and the head-move pass can reconcile it and take it back
    assert.equal(again.outcome?.kind, 'needs_you')
    assert.equal(again.outcome?.unconfirmedApproval, true)
  })

  it('a post that may have succeeded but is found afterwards is recorded as the approval', async () => {
    const t = build({
      ...APPROVE,
      reviewsLater: [
        {
          id: 92,
          state: 'APPROVED',
          user: { login: OWNER },
          body: `${WRITTEN_UP_TO_BETA_25.approved}\n\n${markerFor(HEAD)}`,
        },
      ],
    })
    t.w.approveWith(() => ({ ok: false, kind: 'server', message: 'x' }))
    const step = await t.step()
    assert.equal(step.outcome?.kind, 'approved')
    assert.equal(step.outcome?.reviewId, 92)
  })

  it('a refused approval (not a lost answer) is a needs-you notice, with no outcome of an approval', async () => {
    const t = build(APPROVE)
    t.w.approveWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    const step = await t.step()
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.outcome?.kind, 'needs_you')
  })
})

describe('what a Comment found already posted for the head is', () => {
  it('an approval found for the head is recorded as an approval only with an approval record for that head', async () => {
    const found = [
      {
        id: 55,
        state: 'APPROVED',
        user: { login: OWNER },
        body: `${WRITTEN_UP_TO_BETA_25.approved}\n\n${markerFor(HEAD)}`,
      },
    ]
    const own = build({ ...APPROVE, reviews: found, approvalLogged: true })
    const step = await own.step()
    assert.equal(step.outcome?.kind, 'approved')
    assert.equal(step.outcome?.reviewId, 55)
    assert.deepEqual(own.w.approved(), [])
    // the owner sent PRowlet's draft as an approval by hand: no record, so it is not PRowlet's to take back
    const byHand = build({ ...APPROVE, reviews: found, approvalLogged: false })
    const hand = await byHand.step()
    assert.equal(hand.outcome?.kind, 'posted')
    assert.deepEqual(byHand.w.approved(), [])
  })

  it('a fault after a posted review was found never calls that review a draft', async () => {
    const t = build({
      ...APPROVE,
      reviews: [
        {
          id: 55,
          state: 'APPROVED',
          user: { login: OWNER },
          body: `${WRITTEN_UP_TO_BETA_25.approved}\n\n${markerFor(HEAD)}`,
        },
      ],
      approvalLogged: true,
    })
    t.input.approval.approvalLogged = () => {
      throw new Error('the database is locked')
    }
    const step = await t.step()
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.notification?.reviewId, null)
    assert.deepEqual(t.w.approved(), [])
  })

  it('a kept draft the owner sent as an approval is never claimed, even with an approval record: it has no approval headline', async () => {
    const sent = [
      {
        id: 57,
        state: 'APPROVED',
        user: { login: OWNER },
        body: `No blocking findings. Not approved because: the approval could not be posted.\n\n${markerFor(HEAD)}`,
      },
    ]
    const t = build({ ...APPROVE, reviews: sent, approvalLogged: true })
    const step = await t.step()
    assert.equal(step.outcome?.kind, 'posted')
    assert.deepEqual(t.w.approved(), [])
  })

  it('a Comment found for the head is recorded as posted, even when an approval was decided', async () => {
    const t = build({
      ...APPROVE,
      reviews: [
        { id: 56, state: 'COMMENTED', user: { login: OWNER }, body: `ok\n\n${markerFor(HEAD)}` },
      ],
    })
    const step = await t.step()
    assert.equal(step.outcome?.kind, 'posted')
    assert.deepEqual(t.w.approved(), [])
  })
})

describe('asked again after PRowlet’s approval of the head was dismissed', () => {
  const dismissed = {
    id: 9,
    state: 'DISMISSED',
    user: { login: OWNER },
    body: `${titleLine(APPROVED_TITLE)}\n\n${markerFor(HEAD)}`,
  }

  it('approves only by passing every gate again, and writes a new record first', async () => {
    const t = build({ ...APPROVE, asked: 1, reviews: [dismissed], outcome: outcomeOf() })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.deepEqual(t.logs, ['logged'])
  })

  // asking for the review after it lifts this gate: publishStep-ownAsk.test.ts
  it('does not go over an approval the owner gave by hand, unless they asked for the review since', async () => {
    const byHand = { id: 10, state: 'APPROVED', user: { login: OWNER }, body: 'fine by me' }
    const t = build({ ...APPROVE, asked: 1, reviews: [dismissed, byHand], outcome: outcomeOf() })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
  })
})
